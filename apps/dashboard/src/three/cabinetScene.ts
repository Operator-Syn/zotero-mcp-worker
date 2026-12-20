import {
  AmbientLight,
  BoxGeometry,
  CanvasTexture,
  CylinderGeometry,
  DirectionalLight,
  Group,
  HemisphereLight,
  type Material,
  Mesh,
  MeshStandardMaterial,
  PerspectiveCamera,
  Raycaster,
  Scene,
  SRGBColorSpace,
  Vector2,
  WebGLRenderer,
} from 'three';
import { RoundedBoxGeometry } from 'three/examples/jsm/geometries/RoundedBoxGeometry.js';
import {
  approach,
  BODY_D,
  BODY_H,
  BODY_W,
  CABINET,
  cardText,
  DRAWER_TAU,
  fitDistance,
  pullTarget,
  settled,
  slotX,
} from '~/lib/cabinet';

/**
 * The cabinet, drawn. Everything is built from the numbers in `~/lib/cabinet`, which are the scalars of
 * `cabinet.sculta`; nothing is loaded, so there is no model file to fetch and no loader to ship. Y is up and the front
 * faces the camera (see the note in `cabinet.ts` for how that maps from the Sculta source).
 *
 * The scene draws only while something moves: a still cabinet costs nothing, and a hidden tab draws nothing.
 */

export interface CabinetHandle {
  /** Slide drawer `index` out (its page drawer is open) or back in. */
  setOpen(index: number, open: boolean): void;
  /** Lean one drawer out a little because the pointer is on it, or none. */
  setHover(index: number | null): void;
  /** Rewrite the card on a drawer. */
  setCard(index: number, text: string): void;
  /** Which drawer is under this point, in client coordinates, or null. */
  pick(clientX: number, clientY: number): number | null;
  /** Re-measure the host; the drawing buffer follows its CSS box. */
  resize(): void;
  /** Stop drawing and release everything the GPU holds. Idempotent. */
  stop(): void;
}

export interface CabinetHooks {
  /** The GPU took the context away. The scene stops itself; the page decides what to show instead. */
  readonly onContextLost: () => void;
}

const FOV = 24;
const PALETTE = {
  enamel: 0x4a5750,
  interior: 0x242a26,
  manila: 0xe3c887,
  tray: 0x9d8f6b,
  brass: 0xc7a24d,
  card: 0xf8f5ec,
  ink: '#25408a',
  rule: 'rgba(29, 27, 24, 0.22)',
} as const;

function standard(color: number, roughness: number, metalness = 0): MeshStandardMaterial {
  return new MeshStandardMaterial({ color, roughness, metalness });
}

/** The handwriting on a card. Drawn into a canvas, so the page's own pen face is the one on the cabinet. */
function paintCard(canvas: HTMLCanvasElement, text: string): void {
  const context = canvas.getContext('2d');
  if (context === null) return;
  const { width, height } = canvas;
  context.clearRect(0, 0, width, height);
  context.fillStyle = '#f8f5ec';
  context.fillRect(0, 0, width, height);
  context.strokeStyle = PALETTE.rule;
  context.lineWidth = 2;
  context.strokeRect(5, 5, width - 10, height - 10);
  let size = Math.round(height * 0.78);
  context.textAlign = 'center';
  context.textBaseline = 'middle';
  context.fillStyle = PALETTE.ink;
  do {
    context.font = `${size}px "Reenie Beanie", cursive`;
    size -= 4;
  } while (context.measureText(text).width > width * 0.86 && size > 16);
  context.fillText(text, width / 2, height / 2 + height * 0.04);
}

/**
 * Builds the cabinet inside `host` and starts it, or returns null when there is no WebGL context to be had. The caller
 * has already decided the cabinet is wanted (`whyNoCabinet`); this only fails when the GPU refuses.
 */
export function startCabinet(host: HTMLElement, hooks: CabinetHooks): CabinetHandle | null {
  const disposables: { dispose(): void }[] = [];
  const keep = <T extends { dispose(): void }>(item: T): T => {
    disposables.push(item);
    return item;
  };

  let renderer: WebGLRenderer;
  try {
    renderer = new WebGLRenderer({ antialias: true, alpha: true, powerPreference: 'low-power' });
  } catch {
    return null;
  }
  const canvas = renderer.domElement;
  host.append(canvas);

  const scene = new Scene();
  const camera = new PerspectiveCamera(FOV, 4, 0.1, 40);
  scene.add(new HemisphereLight(0xfff6e0, 0x4d493c, 1.35));
  scene.add(new AmbientLight(0xffffff, 0.35));
  const sun = new DirectionalLight(0xffffff, 2.1);
  sun.position.set(-2.4, 3.2, 4.2);
  scene.add(sun);

  const { count, drawerW, drawerH, drawerD, frontT, gap, wall } = CABINET;
  const cabinet = new Group();
  scene.add(cabinet);

  // The carcass: a top, a bottom, a back wall, the two ends and a divider between neighbours.
  const enamel = keep(standard(PALETTE.enamel, 0.62, 0.25));
  const interior = keep(standard(PALETTE.interior, 0.95));
  const plate = (w: number, h: number, d: number, x: number, y: number, z: number, material: Material) => {
    const geometry = keep(new BoxGeometry(w, h, d));
    const mesh = new Mesh(geometry, material);
    mesh.position.set(x, y, z);
    return mesh;
  };
  const halfH = drawerH / 2 + gap / 2;
  cabinet.add(plate(BODY_W, gap, BODY_D, 0, halfH, 0, enamel));
  cabinet.add(plate(BODY_W, gap, BODY_D, 0, -halfH, 0, enamel));
  cabinet.add(plate(gap, BODY_H, BODY_D, -(BODY_W / 2 - gap / 2), 0, 0, enamel));
  cabinet.add(plate(gap, BODY_H, BODY_D, BODY_W / 2 - gap / 2, 0, 0, enamel));
  cabinet.add(plate(BODY_W, BODY_H, wall, 0, 0, -BODY_D / 2 + wall / 2, interior));
  for (let i = 0; i < count - 1; i += 1) {
    cabinet.add(plate(gap, drawerH, BODY_D, slotX(i) + drawerW / 2 + gap / 2, 0, 0, enamel));
  }

  // The five drawers. `group.position.z` is how far each is pulled.
  const frontGeometry = keep(new RoundedBoxGeometry(drawerW, drawerH, frontT, 2, CABINET.bevelR));
  const trayDepth = drawerD - frontT - wall;
  const trayFloor = keep(new BoxGeometry(drawerW - 2 * wall, wall, trayDepth));
  const traySide = keep(new BoxGeometry(wall, drawerH - 2 * wall, trayDepth));
  const trayBack = keep(new BoxGeometry(drawerW - 4 * wall, drawerH - 2 * wall, wall));
  const handleGeometry = keep(new CylinderGeometry(CABINET.handleR, CABINET.handleR, CABINET.handleW, 14));
  handleGeometry.rotateZ(Math.PI / 2);
  const cardGeometry = keep(new BoxGeometry(CABINET.labelW, CABINET.labelH, CABINET.labelT));
  const manila = keep(standard(PALETTE.manila, 0.82));
  const tray = keep(standard(PALETTE.tray, 0.92));
  const brass = keep(standard(PALETTE.brass, 0.36, 0.55));
  const cardEdge = keep(standard(PALETTE.card, 0.9));

  interface Slot {
    readonly group: Group;
    readonly front: Mesh;
    readonly canvas: HTMLCanvasElement;
    readonly texture: CanvasTexture;
    open: boolean;
    pull: number;
  }
  const slots: Slot[] = [];
  const frontZ = BODY_D / 2 - frontT / 2;

  for (let i = 0; i < count; i += 1) {
    const group = new Group();
    group.position.x = slotX(i);

    const front = new Mesh(frontGeometry, manila);
    front.position.z = frontZ;
    group.add(front);

    const floor = new Mesh(trayFloor, tray);
    floor.position.set(0, -drawerH / 2 + wall * 1.5, frontZ - frontT / 2 - trayDepth / 2);
    group.add(floor);
    for (const side of [-1, 1]) {
      const wallMesh = new Mesh(traySide, tray);
      wallMesh.position.set(side * (drawerW / 2 - wall * 1.5), 0, frontZ - frontT / 2 - trayDepth / 2);
      group.add(wallMesh);
    }
    const back = new Mesh(trayBack, tray);
    back.position.set(0, 0, frontZ - frontT / 2 - trayDepth + wall / 2);
    group.add(back);

    const handle = new Mesh(handleGeometry, brass);
    handle.position.set(0, -drawerH * 0.28, BODY_D / 2 + 0.03);
    group.add(handle);

    const cardCanvas = document.createElement('canvas');
    cardCanvas.width = 256;
    cardCanvas.height = Math.round((256 * CABINET.labelH) / CABINET.labelW);
    const texture = keep(new CanvasTexture(cardCanvas));
    texture.colorSpace = SRGBColorSpace;
    texture.anisotropy = 4;
    const face = keep(new MeshStandardMaterial({ map: texture, roughness: 0.9 }));
    // A box takes six materials in the order +x, -x, +y, -y, +z, -z; only the front carries the writing.
    const card = new Mesh(cardGeometry, [cardEdge, cardEdge, cardEdge, cardEdge, face, cardEdge]);
    card.position.set(0, drawerH * 0.12, BODY_D / 2 + CABINET.labelT / 2);
    group.add(card);

    cabinet.add(group);
    slots.push({ group, front, canvas: cardCanvas, texture, open: false, pull: 0 });
    paintCard(cardCanvas, cardText(''));
    texture.needsUpdate = true;
  }

  const hovered = { index: null as number | null };
  const raycaster = new Raycaster();
  const pointer = new Vector2();
  let disposed = false;
  let looping = false;
  let last = 0;
  let width = 0;
  let height = 0;

  const frame = (now: number) => {
    if (disposed) return;
    const dt = last === 0 ? 0.016 : Math.min(0.05, (now - last) / 1000);
    last = now;
    let moving = false;
    for (const [i, slot] of slots.entries()) {
      const target = pullTarget(slot.open, hovered.index === i);
      slot.pull = settled(slot.pull, target) ? target : approach(slot.pull, target, dt, DRAWER_TAU);
      if (slot.pull !== target) moving = true;
      slot.group.position.z = slot.pull;
    }
    renderer.render(scene, camera);
    if (!moving) {
      renderer.setAnimationLoop(null);
      looping = false;
      last = 0;
    }
  };

  const wake = () => {
    if (disposed || looping || document.hidden) return;
    looping = true;
    last = 0;
    renderer.setAnimationLoop(frame);
  };

  const place = () => {
    const rect = host.getBoundingClientRect();
    const nextWidth = Math.max(1, Math.round(rect.width));
    const nextHeight = Math.max(1, Math.round(rect.height));
    if (nextWidth === width && nextHeight === height) return;
    width = nextWidth;
    height = nextHeight;
    renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
    renderer.setSize(width, height, false);
    camera.aspect = width / height;
    // Framed for the plane a fully pulled drawer reaches, not the cabinet's middle: a pulled drawer is nearer the camera
    // and so drawn larger, and an outer one framed any other way is cut off by the canvas edge. A little above and in
    // front, so the trays of pulled drawers show and the fronts stay readable.
    const pulledPlane = BODY_D / 2 + CABINET.pull;
    const distance = fitDistance(camera.aspect, FOV, BODY_W * 1.04) + pulledPlane;
    const lean = 0.2;
    camera.position.set(0, Math.sin(lean) * distance, Math.cos(lean) * distance);
    camera.lookAt(0, -0.02, 0);
    camera.updateProjectionMatrix();
    renderer.render(scene, camera);
  };

  const onContextLost = (event: Event) => {
    event.preventDefault();
    handle.stop();
    hooks.onContextLost();
  };
  const onVisibility = () => {
    if (document.hidden) {
      renderer.setAnimationLoop(null);
      looping = false;
    } else {
      wake();
    }
  };
  canvas.addEventListener('webglcontextlost', onContextLost);
  document.addEventListener('visibilitychange', onVisibility);

  const handle: CabinetHandle = {
    setOpen(index, open) {
      const slot = slots[index];
      if (slot === undefined || slot.open === open) return;
      slot.open = open;
      wake();
    },
    setHover(index) {
      if (hovered.index === index) return;
      hovered.index = index;
      wake();
    },
    setCard(index, text) {
      const slot = slots[index];
      if (slot === undefined) return;
      paintCard(slot.canvas, cardText(text));
      slot.texture.needsUpdate = true;
      renderer.render(scene, camera);
    },
    pick(clientX, clientY) {
      const rect = canvas.getBoundingClientRect();
      if (rect.width === 0 || rect.height === 0) return null;
      pointer.set(((clientX - rect.left) / rect.width) * 2 - 1, -(((clientY - rect.top) / rect.height) * 2 - 1));
      raycaster.setFromCamera(pointer, camera);
      const hit = raycaster.intersectObjects(
        slots.map((slot) => slot.front),
        false,
      )[0];
      if (hit === undefined) return null;
      const index = slots.findIndex((slot) => slot.front === hit.object);
      return index === -1 ? null : index;
    },
    resize() {
      if (disposed) return;
      place();
    },
    stop() {
      if (disposed) return;
      disposed = true;
      renderer.setAnimationLoop(null);
      canvas.removeEventListener('webglcontextlost', onContextLost);
      document.removeEventListener('visibilitychange', onVisibility);
      for (const item of disposables) item.dispose();
      renderer.dispose();
      canvas.remove();
    },
  };

  place();
  return handle;
}
