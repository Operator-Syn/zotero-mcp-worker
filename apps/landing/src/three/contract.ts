import {
  type CanvasTexture,
  CylinderGeometry,
  FrontSide,
  GLSL3,
  Group,
  LatheGeometry,
  Mesh,
  PerspectiveCamera,
  Scene,
  ShaderMaterial,
  SplineCurve,
  Vector2,
  Vector3,
  WebGLRenderer,
} from 'three';
import {
  FINIAL_PROFILE,
  KNOB_PX,
  OVERHANG_PX,
  readProgress,
  rolls,
  SEAL_AT,
  type Spring,
  sealGoal,
  springSettled,
  stepSpring,
  tipped,
  toWorld,
  type WorldFrame,
} from '~/lib/contract';
import { createTrailing, shouldIdle } from '~/lib/paperStack';
import { damp } from '~/lib/stack';
import { canvasSizing, stackPixelRatio, viewportChanged } from '~/lib/stackLayout';
import { rollEndTexture, sealTexture, woodTexture } from './contractTextures';
import type { SceneHandle, SceneHooks } from './scene';

/**
 * The hardware of the contents scroll on the privacy and terms pages. The paper is HTML, with the contents links
 * written on it (`LegalPage.tsx`); this scene draws what is not paper: two wooden rollers whose thickness trades as the
 * reader goes down the page, a dowel and knobs at each end, and at the foot a red ribbon and a wax seal pressed on.
 * It is drawn over the paper's top and bottom edges, so the paper is clipped by the rollers and nothing can spill past
 * them. Where everything goes is read from the paper element's own rectangle (`[data-contract-scroll]`), in pixels.
 *
 * The camera sits at z = 4 with a field of view that makes the viewport's height exactly two world units at z = 0, so a
 * pixel is `2 / height` units there. Colours are raw sRGB bytes (no colour management), the same as the paper stack.
 */

const CAMERA_Z = 4;
const FOV_DEGREES = (2 * Math.atan(1 / CAMERA_Z) * 180) / Math.PI;

const DOWEL_PX = 4.5;
const SEAL_PX = 17;
const SEAL_THICKNESS_PX = 5;
const BAND_PX = 15;
/** Where the seal sits along the paper, as a fraction of its width from the left. */
const SEAL_ALONG = 0.8;

const PROGRESS_RATE = 7;
const SEAL_STIFFNESS = 240;
const SEAL_DAMPING = 15;
const SETTLE = 2e-4;
const QUIET_MS = 1000;
const MAX_STEP = 0.05;
const MEASURE_DELAY_MS = 150;

const VERTEX = `out vec2 vUv;out vec3 vN;
void main(){vUv=uv;vN=normalize(normalMatrix*normal);gl_Position=projectionMatrix*modelViewMatrix*vec4(position,1);}`;

const FRAGMENT = `uniform sampler2D uMap;uniform vec3 uColor;
in vec2 vUv;in vec3 vN;
layout(location=0)out vec4 o;
void main(){vec3 n=normalize(vN);
#ifdef MAP
vec3 c=texture(uMap,vUv).rgb;
#else
vec3 c=uColor;
#endif
float l=.62+.46*dot(n,normalize(vec3(-.35,.55,.76)));
o=vec4(c*l,1.);}`;

interface SurfaceOptions {
  readonly map?: CanvasTexture;
  readonly rgb?: readonly [number, number, number];
}

function surface(options: SurfaceOptions): ShaderMaterial {
  const [r, g, b] = options.rgb ?? [1, 1, 1];
  return new ShaderMaterial({
    glslVersion: GLSL3,
    vertexShader: VERTEX,
    fragmentShader: FRAGMENT,
    side: FrontSide,
    defines: options.map === undefined ? {} : { MAP: '' },
    uniforms: { uMap: { value: options.map ?? null }, uColor: { value: new Vector3(r, g, b) } },
  });
}

/** A cylinder lying along x, of unit radius and unit length: scale it to a roller. */
function lyingCylinder(): CylinderGeometry {
  const geometry = new CylinderGeometry(1, 1, 1, 48, 1, false);
  geometry.rotateZ(Math.PI / 2);
  return geometry;
}

/**
 * The turned finial on each end of a spindle: a neck, a bead, a cove, a ball and a small point. The profile, as
 * (radius, distance along the spindle) in units of the ball's radius, lives in `FINIAL_PROFILE` (`src/lib/contract.ts`)
 * with its Sculta source (`assets/sculta/finial.sculta`), and is smoothed here with a spline and turned. It lies along +x with its base at the origin.
 */
function finialGeometry(): LatheGeometry {
  const curve = new SplineCurve(FINIAL_PROFILE.map(([radius, along]) => new Vector2(radius, along)));
  const points = curve.getPoints(48).map((point) => new Vector2(Math.max(point.x, 0), point.y));
  const geometry = new LatheGeometry(points, 32);
  geometry.rotateZ(-Math.PI / 2);
  return geometry;
}

/** A cylinder standing along z, of unit radius and unit height, whose +z end faces the reader: scale it to a seal. */
function facingCylinder(): CylinderGeometry {
  const geometry = new CylinderGeometry(1, 1, 1, 40, 1, false);
  geometry.rotateX(Math.PI / 2);
  return geometry;
}

export function startScene(host: HTMLElement, hooks: SceneHooks): SceneHandle | null {
  const textures = [rollEndTexture(), woodTexture(), sealTexture()];
  const [ends, wood, wax] = textures;
  if (ends === null || ends === undefined || wood === null || wood === undefined || wax === null || wax === undefined) {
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

  const rollSide = surface({ rgb: [0.93, 0.88, 0.77] });
  const rollEnd = surface({ map: ends });
  const woodSurface = surface({ map: wood });
  const ribbon = surface({ rgb: [0.75, 0.21, 0.17] });
  const waxSide = surface({ rgb: [0.5, 0.1, 0.07] });
  const waxTop = surface({ map: wax });
  const materials = [rollSide, rollEnd, woodSurface, ribbon, waxSide, waxTop];

  const rollGeometry = lyingCylinder();
  const finial = finialGeometry();
  const sealGeometry = facingCylinder();

  const topRoll = new Mesh(rollGeometry, [rollSide, rollEnd, rollEnd]);
  const bottomRoll = new Mesh(rollGeometry, [rollSide, rollEnd, rollEnd]);
  const topDowel = new Mesh(rollGeometry, woodSurface);
  const bottomDowel = new Mesh(rollGeometry, woodSurface);
  const knobs = [0, 1, 2, 3].map(() => new Mesh(finial, woodSurface));
  const band = new Mesh(rollGeometry, ribbon);
  const seal = new Mesh(sealGeometry, [waxSide, waxTop, waxSide]);
  scroll.add(topRoll, bottomRoll, topDowel, bottomDowel, band, seal, ...knobs);

  let frameOf: WorldFrame | null = null;
  let paperWidthWorld = 0;
  let target = readProgress(window.scrollY, document.documentElement.scrollHeight, window.innerHeight);
  let shown = target;
  let sealSpring: Spring = { x: sealGoal(target), v: 0 };
  let tieShown = target >= SEAL_AT;

  let laidOut = { width: 0, height: 0 };
  let disposed = false;
  let looping = false;
  let reported: 'running' | 'idle' | null = null;
  let last = -1;
  let lastMotionAt = performance.now();

  /** Every moving part from the state: radii from progress, the seal's drop. Nothing is drawn without a paper to hang from. */
  const apply = () => {
    scroll.visible = frameOf !== null;
    if (frameOf === null) return;
    const { perPx, centreX, topY, bottomY } = frameOf;
    const { top, bottom } = rolls(shown);
    const width = paperWidthWorld;
    const spindle = width + 2 * OVERHANG_PX * perPx;
    const reach = spindle / 2;
    const topR = top * perPx;
    const bottomR = bottom * perPx;
    const dowel = DOWEL_PX * perPx;
    const knob = KNOB_PX * perPx;

    topRoll.scale.set(width, topR, topR);
    topRoll.position.set(centreX, topY, 0);
    bottomRoll.scale.set(width, bottomR, bottomR);
    bottomRoll.position.set(centreX, bottomY, 0);
    topDowel.scale.set(spindle, dowel, dowel);
    topDowel.position.set(centreX, topY, 0);
    bottomDowel.scale.set(spindle, dowel, dowel);
    bottomDowel.position.set(centreX, bottomY, 0);

    // The finial's base sits on the dowel's end and it points outward, so the left pair is turned half a revolution.
    const ends: readonly [Mesh, number, number, 1 | -1][] = [
      [knobs[0] as Mesh, centreX - reach, topY, -1],
      [knobs[1] as Mesh, centreX + reach, topY, 1],
      [knobs[2] as Mesh, centreX - reach, bottomY, -1],
      [knobs[3] as Mesh, centreX + reach, bottomY, 1],
    ];
    for (const [mesh, x, y, side] of ends) {
      mesh.scale.set(knob, knob, knob);
      mesh.position.set(x, y, 0);
      mesh.rotation.z = side === 1 ? 0 : Math.PI;
    }

    // The ribbon and the seal belong to the foot of the page. `sealSpring.x` is 0 when open, 1 when tied, and
    // overshoots on the way, which is the thump; the seal falls from above the roller as it goes.
    // The ribbon and the seal leave the way they arrive: as `sealSpring.x` falls from 1 the seal lifts off the roll,
    // shrinks and goes, so an untied scroll looks like one with no seal rather than one whose seal blinked out.
    const tied = Math.max(0, Math.min(sealSpring.x, 1.2));
    const gone = Math.max(0, 1 - Math.min(sealSpring.x, 1));
    const showSeal = sealSpring.x > 0.02;
    band.visible = showSeal;
    seal.visible = showSeal;
    const bandX = centreX - width / 2 + width * SEAL_ALONG;
    const bandWidth = BAND_PX * perPx * Math.min(tied, 1) * (1 - 0.35 * gone);
    band.scale.set(bandWidth, bottomR * 1.04, bottomR * 1.04);
    band.position.set(bandX, bottomY, 0);
    const press = (0.8 + 0.2 * tied) * (1 - 0.45 * gone);
    seal.scale.set(SEAL_PX * perPx * press, SEAL_PX * perPx * press, SEAL_THICKNESS_PX * perPx * (1 - 0.5 * gone));
    seal.position.set(bandX, bottomY, bottomR * 1.04 + (1 - Math.min(sealSpring.x, 1)) * 0.16);
  };

  /** Read the paper's rectangle and lay the hardware on it. Hidden or too narrow (a phone) means nothing is drawn. */
  const place = () => {
    const anchor = document.querySelector('[data-contract-scroll]');
    const rect = anchor === null ? null : anchor.getBoundingClientRect();
    frameOf = rect === null ? null : toWorld(rect, { width: host.clientWidth, height: host.clientHeight });
    paperWidthWorld = rect === null || frameOf === null ? 0 : rect.width * frameOf.perPx;
    apply();
  };

  const frame = (time: number) => {
    const dt = last < 0 ? 1 / 60 : Math.min((time - last) / 1000, MAX_STEP);
    last = time;

    shown = damp(shown, target, PROGRESS_RATE, dt);
    // The threshold has a gap: once tied the seal stays until the reader is well up the page, so it cannot flicker.
    tieShown = tipped(tieShown, target);
    const sealTo = tieShown ? 1 : 0;
    sealSpring = stepSpring(sealSpring, sealTo, SEAL_STIFFNESS, SEAL_DAMPING, dt);

    apply();
    renderer.render(scene, camera);

    const settled = Math.abs(shown - target) < SETTLE && springSettled(sealSpring, sealTo, SETTLE * 10);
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
    target = readProgress(window.scrollY, document.documentElement.scrollHeight, window.innerHeight);
    touch();
  };
  const onResize = () => {
    if (!viewportChanged(laidOut, { width: window.innerWidth, height: window.innerHeight })) return;
    resize();
    remeasure.call();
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
      document.removeEventListener('visibilitychange', onVisibility);
      rollGeometry.dispose();
      finial.dispose();
      sealGeometry.dispose();
      for (const material of materials) material.dispose();
      for (const made of textures) made?.dispose();
      renderer.dispose();
      if (!renderer.getContext().isContextLost()) renderer.forceContextLoss();
      canvas.remove();
    },
  };
}
