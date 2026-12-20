import {
  type CanvasTexture,
  CylinderGeometry,
  DoubleSide,
  FrontSide,
  GLSL3,
  Group,
  Mesh,
  PerspectiveCamera,
  PlaneGeometry,
  Scene,
  ShaderMaterial,
  SphereGeometry,
  Vector2,
  Vector3,
  WebGLRenderer,
} from 'three';
import {
  bowGoal,
  type ContractLayout,
  KNOB,
  layoutFor,
  OVERHANG,
  readProgress,
  rolls,
  type Spring,
  sealGoal,
  springSettled,
  stepSpring,
  Y_BOTTOM,
  Y_TOP,
} from '~/lib/contract';
import { createTrailing, shouldIdle } from '~/lib/paperStack';
import { damp } from '~/lib/stack';
import { canvasSizing, stackPixelRatio, viewportChanged } from '~/lib/stackLayout';
import { leafTexture, rollEndTexture, sealTexture, shadowTexture, woodTexture } from './contractTextures';
import type { SceneHandle, SceneHooks } from './scene';

/**
 * The contract behind the privacy and terms pages: a long scroll on two turned spindles, standing in the margin.
 * Reading moves the paper from the top roll to the bottom one, the paper billows as the page is scrolled fast, and at
 * the foot of the page a red ribbon ties the roll and a wax seal is pressed onto it. One object, driven by one number
 * (how far down the page the reader is). The camera sits at z = 4 with a field of view that makes the viewport's height
 * exactly two world units at z = 0, the same as the paper stack, so `src/lib/contract.ts` can think in those units.
 *
 * Colours are written as raw sRGB bytes (no colour management), the same as the stack's shader, so they match the page.
 */

const CAMERA_Z = 4;
const FOV_DEGREES = (2 * Math.atan(1 / CAMERA_Z) * 180) / Math.PI;

const SPAN = Y_TOP - Y_BOTTOM;
const DOWEL_RADIUS = 0.026;
const SEAL_RADIUS = 0.078;
const SEAL_THICKNESS = 0.026;
const BAND_LENGTH = 0.085;

const BASE_TURN = { x: 0.07, y: -0.34, z: -0.045 };
const LEAN_ANGLE = (4 * Math.PI) / 180;

const PROGRESS_RATE = 7;
const LEAN_RATE = 6;
const SPEED_DECAY = 7;
const BOW_STIFFNESS = 180;
const BOW_DAMPING = 9;
const SEAL_STIFFNESS = 240;
const SEAL_DAMPING = 15;
const SETTLE = 2e-4;
const QUIET_MS = 1000;
const MAX_STEP = 0.05;
const MEASURE_DELAY_MS = 150;

const VERTEX = `uniform float uBow;uniform vec2 uSize;
out vec2 vUv;out vec3 vN;
void main(){vUv=uv;vec3 p=position,n=normal;
#ifdef BOW
float sy=sin(uv.y*3.14159),cy=cos(uv.y*3.14159),sx=sin(uv.x*3.14159),cx=cos(uv.x*3.14159),w=.55+.45*sx;
p.z+=uBow*sy*w;
n=normalize(vec3(-uBow*sy*.45*3.14159*cx/uSize.x,-uBow*cy*w*3.14159/uSize.y,1.));
#endif
vN=normalize(normalMatrix*n);gl_Position=projectionMatrix*modelViewMatrix*vec4(p,1);}`;

const FRAGMENT = `uniform sampler2D uMap;uniform vec3 uColor;
in vec2 vUv;in vec3 vN;
layout(location=0)out vec4 o;
void main(){vec3 n=normalize(vN);bool f=gl_FrontFacing;if(!f)n=-n;
#ifdef MAP
vec4 t=texture(uMap,vUv);vec3 c=t.rgb;
#else
vec4 t=vec4(1.);vec3 c=uColor;
#endif
#ifdef FLAT
o=vec4(c,t.a);
#else
float l=.7+.38*dot(n,normalize(vec3(-.45,.6,.66)));
o=vec4(c*l*(f?1.:.9),t.a);
#endif
}`;

interface SurfaceOptions {
  readonly map?: CanvasTexture;
  readonly rgb?: readonly [number, number, number];
  readonly bow?: boolean;
  readonly flat?: boolean;
  readonly doubleSided?: boolean;
  readonly alpha?: boolean;
}

interface Surface {
  readonly material: ShaderMaterial;
  readonly bow: { value: number };
  readonly size: Vector2;
}

function surface(options: SurfaceOptions): Surface {
  const bow = { value: 0 };
  const size = new Vector2(1, 1);
  const [r, g, b] = options.rgb ?? [1, 1, 1];
  const defines: Record<string, string> = {};
  if (options.map !== undefined) defines.MAP = '';
  if (options.bow === true) defines.BOW = '';
  if (options.flat === true) defines.FLAT = '';
  const material = new ShaderMaterial({
    glslVersion: GLSL3,
    vertexShader: VERTEX,
    fragmentShader: FRAGMENT,
    side: options.doubleSided === true ? DoubleSide : FrontSide,
    transparent: options.alpha === true,
    depthWrite: options.alpha !== true,
    defines,
    uniforms: {
      uMap: { value: options.map ?? null },
      uColor: { value: new Vector3(r, g, b) },
      uBow: bow,
      uSize: { value: size },
    },
  });
  return { material, bow, size };
}

/** A cylinder lying along x, of unit radius and unit length: scale it to a roll. */
function lyingCylinder(): CylinderGeometry {
  const geometry = new CylinderGeometry(1, 1, 1, 48, 1, false);
  geometry.rotateZ(Math.PI / 2);
  return geometry;
}

/** A cylinder standing along z, of unit radius and unit height, whose +z end faces the reader: scale it to a seal. */
function facingCylinder(): CylinderGeometry {
  const geometry = new CylinderGeometry(1, 1, 1, 40, 1, false);
  geometry.rotateX(Math.PI / 2);
  return geometry;
}

export function startScene(host: HTMLElement, hooks: SceneHooks): SceneHandle | null {
  const textures = [leafTexture(), rollEndTexture(), woodTexture(), sealTexture(), shadowTexture()];
  const [leaf, ends, wood, wax, pool] = textures;
  if (
    leaf === null ||
    leaf === undefined ||
    ends === null ||
    ends === undefined ||
    wood === null ||
    wood === undefined ||
    wax === null ||
    wax === undefined ||
    pool === null ||
    pool === undefined
  ) {
    for (const made of textures) made?.dispose();
    return null;
  }

  const renderer = new WebGLRenderer({ antialias: true, alpha: true, powerPreference: 'low-power' });
  renderer.setClearColor(0x000000, 0);
  const canvas = renderer.domElement;
  const scene = new Scene();
  const camera = new PerspectiveCamera(FOV_DEGREES, 1, 0.1, 30);
  camera.position.z = CAMERA_Z;
  const scroll = new Group();
  scene.add(scroll);

  const paperSurface = surface({ map: leaf, bow: true, doubleSided: true });
  const rollSide = surface({ rgb: [0.9, 0.86, 0.76] });
  const rollEnd = surface({ map: ends });
  const woodSurface = surface({ map: wood });
  const ribbon = surface({ rgb: [0.75, 0.21, 0.17] });
  const waxSide = surface({ rgb: [0.5, 0.1, 0.07] });
  const waxTop = surface({ map: wax });
  const poolSurface = surface({ map: pool, flat: true, alpha: true });
  const materials = [paperSurface, rollSide, rollEnd, woodSurface, ribbon, waxSide, waxTop, poolSurface].map(
    (made) => made.material,
  );

  const rollGeometry = lyingCylinder();
  const sphere = new SphereGeometry(1, 20, 14);
  const sealGeometry = facingCylinder();
  const sheetGeometry = new PlaneGeometry(1, 1);
  let paperGeometry = new PlaneGeometry(1, SPAN, 10, 28);

  const paper = new Mesh(paperGeometry, paperSurface.material);
  const topRoll = new Mesh(rollGeometry, [rollSide.material, rollEnd.material, rollEnd.material]);
  const bottomRoll = new Mesh(rollGeometry, [rollSide.material, rollEnd.material, rollEnd.material]);
  const topDowel = new Mesh(rollGeometry, woodSurface.material);
  const bottomDowel = new Mesh(rollGeometry, woodSurface.material);
  const knobs = [0, 1, 2, 3].map(() => new Mesh(sphere, woodSurface.material));
  const band = new Mesh(rollGeometry, ribbon.material);
  const seal = new Mesh(sealGeometry, [waxSide.material, waxTop.material, waxSide.material]);
  const shadow = new Mesh(sheetGeometry, poolSurface.material);
  shadow.position.z = -0.38;
  scroll.add(shadow, paper, topRoll, bottomRoll, topDowel, bottomDowel, band, seal, ...knobs);

  let layout: ContractLayout = layoutFor({ width: 1440, height: 900, sheetRight: 1196 });
  let target = readProgress(window.scrollY, document.documentElement.scrollHeight, window.innerHeight);
  let shown = target;
  let bow: Spring = { x: 0, v: 0 };
  let sealSpring: Spring = { x: sealGoal(target), v: 0 };
  let speed = 0;
  let lastScrollY = window.scrollY;
  let lastScrollAt = performance.now();
  const lean = { x: 0, y: 0 };
  const leanGoal = { x: 0, y: 0 };

  let laidOut = { width: 0, height: 0 };
  let disposed = false;
  let looping = false;
  let reported: 'running' | 'idle' | null = null;
  let last = -1;
  let lastMotionAt = performance.now();

  /** Every moving part from the state: radii from progress, the paper's bow, the seal's drop. */
  const apply = () => {
    const { top, bottom } = rolls(shown);
    const length = layout.paperWidth;
    const spindle = length + 2 * OVERHANG;

    topRoll.scale.set(length, top, top);
    topRoll.position.set(0, Y_TOP, -top);
    bottomRoll.scale.set(length, bottom, bottom);
    bottomRoll.position.set(0, Y_BOTTOM, -bottom);
    topDowel.scale.set(spindle, DOWEL_RADIUS, DOWEL_RADIUS);
    topDowel.position.set(0, Y_TOP, -top);
    bottomDowel.scale.set(spindle, DOWEL_RADIUS, DOWEL_RADIUS);
    bottomDowel.position.set(0, Y_BOTTOM, -bottom);

    const ends: readonly [Mesh, number, number, number][] = [
      [knobs[0] as Mesh, -spindle / 2, Y_TOP, -top],
      [knobs[1] as Mesh, spindle / 2, Y_TOP, -top],
      [knobs[2] as Mesh, -spindle / 2, Y_BOTTOM, -bottom],
      [knobs[3] as Mesh, spindle / 2, Y_BOTTOM, -bottom],
    ];
    for (const [knob, x, y, z] of ends) {
      knob.scale.set(KNOB * 0.75, KNOB, KNOB);
      knob.position.set(x, y, z);
    }

    paperSurface.bow.value = bow.x;

    // The ribbon and the seal belong to the foot of the page. `sealSpring.x` is 0 when open, 1 when tied, and
    // overshoots on the way, which is the thump; the seal falls from above the roll as it goes.
    const tied = Math.max(0, Math.min(sealSpring.x, 1.2));
    const showSeal = sealSpring.x > 0.01;
    band.visible = showSeal;
    seal.visible = showSeal;
    const bandX = length * 0.16;
    band.scale.set(BAND_LENGTH * Math.min(tied, 1), bottom * 1.014, bottom * 1.014);
    band.position.set(bandX, Y_BOTTOM, -bottom);
    const press = 0.8 + 0.2 * tied;
    seal.scale.set(SEAL_RADIUS * press, SEAL_RADIUS * press, SEAL_THICKNESS);
    seal.position.set(bandX, Y_BOTTOM, 0.012 + Math.max(0, 1 - sealSpring.x) * 0.16);

    scroll.position.x = layout.centreX;
    scroll.rotation.set(BASE_TURN.x + lean.x, BASE_TURN.y + lean.y, BASE_TURN.z);
  };

  /** The paper and its pool of shadow depend on the width the layout gives them. */
  const rebuild = () => {
    paperGeometry.dispose();
    paperGeometry = new PlaneGeometry(layout.paperWidth, SPAN, 10, 28);
    paper.geometry = paperGeometry;
    paperSurface.size.set(layout.paperWidth, SPAN);
    shadow.scale.set(layout.paperWidth * 2.3, (SPAN + 0.3) / 0.8, 1);
    shadow.position.x = 0.06;
    shadow.position.y = -0.04;
  };

  const place = () => {
    const anchor = document.querySelector('[data-contract-anchor]');
    const sheetRight = anchor === null ? host.clientWidth * 0.72 : anchor.getBoundingClientRect().right;
    layout = layoutFor({ width: host.clientWidth, height: host.clientHeight, sheetRight });
    rebuild();
    apply();
  };

  const frame = (time: number) => {
    const dt = last < 0 ? 1 / 60 : Math.min((time - last) / 1000, MAX_STEP);
    last = time;

    shown = damp(shown, target, PROGRESS_RATE, dt);
    speed *= Math.exp(-SPEED_DECAY * dt);
    const bowTo = bowGoal(speed);
    bow = stepSpring(bow, bowTo, BOW_STIFFNESS, BOW_DAMPING, dt);
    const sealTo = sealGoal(target);
    sealSpring = stepSpring(sealSpring, sealTo, SEAL_STIFFNESS, SEAL_DAMPING, dt);
    lean.x = damp(lean.x, leanGoal.x, LEAN_RATE, dt);
    lean.y = damp(lean.y, leanGoal.y, LEAN_RATE, dt);

    apply();
    renderer.render(scene, camera);

    const settled =
      Math.abs(shown - target) < SETTLE &&
      Math.abs(speed) < 5 &&
      springSettled(bow, bowTo, SETTLE) &&
      springSettled(sealSpring, sealTo, SETTLE * 10) &&
      Math.abs(lean.x - leanGoal.x) < SETTLE &&
      Math.abs(lean.y - leanGoal.y) < SETTLE;
    if (shouldIdle(settled, time, lastMotionAt, QUIET_MS)) {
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
    const size = canvasSizing({ width: host.clientWidth, height: host.clientHeight });
    camera.aspect = size.width / size.height;
    camera.updateProjectionMatrix();
    renderer.setPixelRatio(stackPixelRatio(window.devicePixelRatio, window.innerWidth, window.innerHeight));
    // Only the drawing buffer is sized here; the canvas's CSS box is the host's, as for the paper stack.
    renderer.setSize(size.width, size.height, size.updateStyle);
    place();
  };

  const remeasure = createTrailing(
    () => {
      place();
      touch();
    },
    MEASURE_DELAY_MS,
    { set: (run, delay) => window.setTimeout(run, delay), clear: (id) => window.clearTimeout(id) },
  );

  const onScroll = () => {
    const now = performance.now();
    const seconds = Math.max((now - lastScrollAt) / 1000, 1 / 240);
    // Smoothed, so one coarse wheel notch does not read as a fling.
    speed = speed * 0.6 + ((window.scrollY - lastScrollY) / seconds) * 0.4;
    lastScrollY = window.scrollY;
    lastScrollAt = now;
    target = readProgress(window.scrollY, document.documentElement.scrollHeight, window.innerHeight);
    touch();
  };
  const onResize = () => {
    if (!viewportChanged(laidOut, { width: window.innerWidth, height: window.innerHeight })) return;
    resize();
    remeasure.call();
    touch();
  };
  const onPointerMove = (event: PointerEvent) => {
    if (event.pointerType !== 'mouse') return;
    leanGoal.y = ((event.clientX / Math.max(window.innerWidth, 1)) * 2 - 1) * LEAN_ANGLE;
    leanGoal.x = ((event.clientY / Math.max(window.innerHeight, 1)) * 2 - 1) * LEAN_ANGLE;
    touch();
  };
  const onPointerLeave = (event: PointerEvent) => {
    if (event.pointerType !== 'mouse') return;
    leanGoal.x = 0;
    leanGoal.y = 0;
    touch();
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
      paperGeometry.dispose();
      rollGeometry.dispose();
      sphere.dispose();
      sealGeometry.dispose();
      sheetGeometry.dispose();
      for (const material of materials) material.dispose();
      for (const made of textures) made?.dispose();
      renderer.dispose();
      if (!renderer.getContext().isContextLost()) renderer.forceContextLoss();
      canvas.remove();
    },
  };
}
