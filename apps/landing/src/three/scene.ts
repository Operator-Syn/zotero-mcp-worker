import {
  type CanvasTexture,
  DoubleSide,
  GLSL3,
  Group,
  Mesh,
  PerspectiveCamera,
  PlaneGeometry,
  Scene,
  ShaderMaterial,
  WebGLRenderer,
} from 'three';
import { createTrailing, poseSettled, shouldIdle } from '~/lib/paperStack';
import { beatPosition, damp, focusFor, type MutablePose, POSE_KEYS, SHEET_COUNT, sheetPose } from '~/lib/stack';
import { canvasSizing, layoutFor, type StackLayout, stackPixelRatio, viewportChanged } from '~/lib/stackLayout';
import { paperTexture } from './paperTexture';
import { FRAGMENT, VERTEX } from './shaders';

export interface SceneHooks {
  /** The loop is drawing frames (first frame, and every wake). */
  onRunning(): void;
  /** Everything has settled and the loop has stopped. */
  onIdle(): void;
  /** The GL context was lost. The caller stops the scene; it is not restored. */
  onLost(): void;
}

export interface SceneHandle {
  /** Stop, free every GPU resource and remove the canvas. */
  stop(): void;
}

const SHEET_WIDTH = 1.1;
const SHEET_HEIGHT = 1.55;
const SEGMENTS_X = 18;
const SEGMENTS_Y = 26;
/** The camera sits here; the shader fades sheets past this plus 0.2 (see shaders.ts). */
const CAMERA_Z = 4;
const FOV_DEGREES = (2 * Math.atan(1 / CAMERA_Z) * 180) / Math.PI;

const POSE_RATE = 5;
const LEAN_RATE = 6;
const SETTLE_EPSILON = 5e-4;
const QUIET_MS = 1000;
const MAX_STEP = 0.05;
const MEASURE_DELAY_MS = 150;
const LEAN_ANGLE = (3 * Math.PI) / 180;
const PARALLAX_X = 0.05;
const PARALLAX_Y = 0.035;

function blankPose(): MutablePose {
  return { x: 0, y: 0, z: 0, rotX: 0, rotY: 0, rotZ: 0, bend: 0 };
}

function dampPose(pose: MutablePose, goal: MutablePose, rate: number, dt: number): boolean {
  for (let key = 0; key < POSE_KEYS.length; key += 1) {
    const name = POSE_KEYS[key];
    if (name !== undefined) pose[name] = damp(pose[name], goal[name], rate, dt);
  }
  return poseSettled(pose, goal, SETTLE_EPSILON);
}

function copyPose(from: MutablePose, to: MutablePose): void {
  for (let key = 0; key < POSE_KEYS.length; key += 1) {
    const name = POSE_KEYS[key];
    if (name !== undefined) to[name] = from[name];
  }
}

interface Sheet {
  readonly mesh: Mesh;
  readonly material: ShaderMaterial;
  readonly bend: { value: number };
  readonly pose: MutablePose;
  readonly goal: MutablePose;
}

export function startScene(host: HTMLElement, hooks: SceneHooks): SceneHandle | null {
  const textures: CanvasTexture[] = [];
  for (let index = 0; index < SHEET_COUNT; index += 1) {
    const texture = paperTexture(index);
    if (texture === null) {
      for (const made of textures) made.dispose();
      return null;
    }
    textures.push(texture);
  }

  const renderer = new WebGLRenderer({ antialias: true, alpha: true, powerPreference: 'low-power' });
  renderer.setClearColor(0x000000, 0);
  const canvas = renderer.domElement;
  const scene = new Scene();
  const camera = new PerspectiveCamera(FOV_DEGREES, 1, 0.1, 30);
  camera.position.z = CAMERA_Z;
  const stack = new Group();
  scene.add(stack);

  const geometry = new PlaneGeometry(SHEET_WIDTH, SHEET_HEIGHT, SEGMENTS_X, SEGMENTS_Y);
  const sheets: Sheet[] = textures.map((texture) => {
    const bend = { value: 0 };
    const material = new ShaderMaterial({
      glslVersion: GLSL3,
      vertexShader: VERTEX,
      fragmentShader: FRAGMENT,
      side: DoubleSide,
      uniforms: { uMap: { value: texture }, uBend: bend },
    });
    const mesh = new Mesh(geometry, material);
    stack.add(mesh);
    return { mesh, material, bend, pose: blankPose(), goal: blankPose() };
  });

  // The pointer lean reuses the pose fields: x, y for the parallax, rotX, rotY for the tilt.
  const lean = blankPose();
  const leanGoal = blankPose();

  let centres: number[] = [];
  let aspect = 1;
  let arrangement: StackLayout = layoutFor(aspect);
  let laidOut = { width: 0, height: 0 };
  let disposed = false;
  let looping = false;
  let reported: 'running' | 'idle' | null = null;
  let last = -1;
  let lastMotionAt = performance.now();

  const retarget = () => {
    const beat = beatPosition(centres, window.scrollY + window.innerHeight / 2);
    const focus = focusFor(beat, centres.length, SHEET_COUNT);
    sheets.forEach((sheet, index) => {
      copyPose(sheetPose(index, focus, aspect, arrangement.layout), sheet.goal);
    });
  };

  const measure = () => {
    const found = document.querySelectorAll('[data-beat]');
    const next: number[] = [];
    for (let index = 0; index < found.length; index += 1) {
      const box = found[index]?.getBoundingClientRect();
      if (box !== undefined) next.push(box.top + box.height / 2 + window.scrollY);
    }
    centres = next;
    retarget();
  };

  const frame = (time: number) => {
    const dt = last < 0 ? 1 / 60 : Math.min((time - last) / 1000, MAX_STEP);
    last = time;

    let allSettled = dampPose(lean, leanGoal, LEAN_RATE, dt);
    for (let index = 0; index < sheets.length; index += 1) {
      const sheet = sheets[index];
      if (sheet === undefined) continue;
      if (!dampPose(sheet.pose, sheet.goal, POSE_RATE, dt)) allSettled = false;
      const { pose } = sheet;
      sheet.mesh.position.set(pose.x, pose.y, pose.z);
      sheet.mesh.rotation.set(pose.rotX, pose.rotY, pose.rotZ);
      sheet.bend.value = pose.bend;
    }
    stack.rotation.set(lean.rotX, lean.rotY, 0);
    stack.position.set(lean.x, lean.y, 0);
    renderer.render(scene, camera);

    if (shouldIdle(allSettled, time, lastMotionAt, QUIET_MS)) {
      renderer.setAnimationLoop(null);
      looping = false;
      reported = 'idle';
      hooks.onIdle();
    }
  };

  const wake = () => {
    if (disposed || document.hidden || looping) return;
    looping = true;
    last = -1;
    renderer.setAnimationLoop(frame);
    if (reported !== 'running') {
      reported = 'running';
      hooks.onRunning();
    }
  };

  const touch = () => {
    lastMotionAt = performance.now();
    wake();
  };

  const resize = () => {
    laidOut = { width: window.innerWidth, height: window.innerHeight };
    const canvasSize = canvasSizing({ width: host.clientWidth, height: host.clientHeight });
    aspect = canvasSize.width / canvasSize.height;
    arrangement = layoutFor(aspect);
    for (const sheet of sheets) sheet.mesh.scale.setScalar(arrangement.scale);
    camera.aspect = aspect;
    camera.updateProjectionMatrix();
    renderer.setPixelRatio(stackPixelRatio(window.devicePixelRatio, window.innerWidth, window.innerHeight));
    // Only the drawing buffer is sized here. The canvas's CSS box is the host's (`[&_canvas]:size-full` in
    // `PaperStack.tsx`), so a viewport that changes without a layout (a URL bar sliding away) never shows a stale box.
    renderer.setSize(canvasSize.width, canvasSize.height, canvasSize.updateStyle);
    retarget();
  };

  const remeasure = createTrailing(
    () => {
      measure();
      touch();
    },
    MEASURE_DELAY_MS,
    { set: (run, delay) => window.setTimeout(run, delay), clear: (id) => window.clearTimeout(id) },
  );

  const onScroll = () => {
    retarget();
    touch();
  };
  const onResize = () => {
    if (!viewportChanged(laidOut, { width: window.innerWidth, height: window.innerHeight })) return;
    resize();
    remeasure.call();
    touch();
  };
  const leanTo = (px: number, py: number) => {
    leanGoal.rotY = px * LEAN_ANGLE;
    leanGoal.rotX = py * LEAN_ANGLE;
    leanGoal.x = px * PARALLAX_X;
    leanGoal.y = -py * PARALLAX_Y;
    touch();
  };
  const onPointerMove = (event: PointerEvent) => {
    if (event.pointerType !== 'mouse') return;
    leanTo(
      (event.clientX / Math.max(window.innerWidth, 1)) * 2 - 1,
      (event.clientY / Math.max(window.innerHeight, 1)) * 2 - 1,
    );
  };
  const onPointerLeave = (event: PointerEvent) => {
    if (event.pointerType === 'mouse') leanTo(0, 0);
  };
  const onVisibility = () => {
    if (document.hidden) {
      renderer.setAnimationLoop(null);
      looping = false;
    } else {
      touch();
    }
  };
  const onContextLost = () => hooks.onLost();
  const observer = new ResizeObserver(() => remeasure.call());

  host.appendChild(canvas);
  canvas.addEventListener('webglcontextlost', onContextLost);
  window.addEventListener('scroll', onScroll, { passive: true });
  window.addEventListener('resize', onResize);
  window.addEventListener('pointermove', onPointerMove, { passive: true });
  document.documentElement.addEventListener('pointerleave', onPointerLeave);
  document.addEventListener('visibilitychange', onVisibility);
  observer.observe(document.body);

  resize();
  measure();
  for (const sheet of sheets) copyPose(sheet.goal, sheet.pose);
  wake();

  return {
    stop() {
      if (disposed) return;
      disposed = true;
      renderer.setAnimationLoop(null);
      remeasure.cancel();
      observer.disconnect();
      canvas.removeEventListener('webglcontextlost', onContextLost);
      window.removeEventListener('scroll', onScroll);
      window.removeEventListener('resize', onResize);
      window.removeEventListener('pointermove', onPointerMove);
      document.documentElement.removeEventListener('pointerleave', onPointerLeave);
      document.removeEventListener('visibilitychange', onVisibility);
      geometry.dispose();
      for (const sheet of sheets) sheet.material.dispose();
      for (const texture of textures) texture.dispose();
      renderer.dispose();
      if (!renderer.getContext().isContextLost()) renderer.forceContextLoss();
      canvas.remove();
    },
  };
}
