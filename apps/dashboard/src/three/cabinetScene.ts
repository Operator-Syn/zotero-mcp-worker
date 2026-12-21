import {
  AmbientLight,
  BoxGeometry,
  CanvasTexture,
  Color,
  CylinderGeometry,
  DirectionalLight,
  ExtrudeGeometry,
  Group,
  HemisphereLight,
  LatheGeometry,
  type Material,
  Mesh,
  MeshStandardMaterial,
  PerspectiveCamera,
  Raycaster,
  Scene,
  Shape,
  SRGBColorSpace,
  Vector2,
  WebGLRenderer,
} from 'three';
import { RoundedBoxGeometry } from 'three/examples/jsm/geometries/RoundedBoxGeometry.js';
import {
  ALLOWANCE_SLOT,
  BODY_D,
  BODY_H,
  BODY_W,
  CABINET,
  cardText,
  fitDistance,
  flagThreshold,
  flagX,
  frameExtent,
  INTRO_OUT,
  INTRO_STAGGER,
  LEAN_YAW,
  leanFor,
  pullTarget,
  REST_YAW,
  type Spring,
  slotY,
  springSettled,
  stepSpring,
} from '~/lib/cabinet';
import { ribbonOutline, SEAL, SEAL_PLACEMENT, waxProfile } from '~/lib/seal';

/**
 * The cabinet, drawn. Everything is built from the numbers in `~/lib/cabinet`, which are the scalars of `cabinet.sculta`;
 * nothing is loaded, so there is no model file to fetch and no loader to ship. Y is up and the front faces the camera, turned
 * toward the sheet beside it (see the note in `cabinet.ts` for how that maps from the Sculta source).
 *
 * It moves with one spring (`SPRING`): each drawer's pull, its glow, each flag's rise and the cabinet's lean toward the
 * pointer. The scene draws only while something is still moving: a still cabinet costs nothing, and a hidden tab draws
 * nothing.
 */

export interface CabinetHandle {
  /** Slide drawer `index` out (its page drawer is open) or back in. */
  setOpen(index: number, open: boolean): void;
  /** Whether the drawer at `index` wears the wax seal (only the allowance drawer has one). */
  setSeal(index: number, on: boolean): void;
  /** Lean one drawer out a little because it is pointed at or focused, or none. */
  setHover(index: number | null): void;
  /** Push one drawer in because it is pressed, or none. */
  setPress(index: number | null): void;
  /** Rewrite the card on a drawer; a changed value also knocks the drawer, so a live number is felt as well as read. */
  setCard(index: number, label: string, value: string): void;
  /** How many flags the drawer shows when it is out. */
  setFolders(index: number, count: number): void;
  /** Turn toward the pointer, given its offset in CSS pixels from the cabinet's centre. */
  lean(dx: number, dy: number): void;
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
  manilaLit: 0xf3dd9b,
  tray: 0x9d8f6b,
  brass: 0xc7a24d,
  card: 0xf8f5ec,
  ink: '#25408a',
  soft: '#4a463f',
  rule: 'rgba(29, 27, 24, 0.22)',
  /** The wax seal, taken from the model's own two materials. */
  sealWax: 0xb3291f,
  sealRibbon: 0x8c1c16,
} as const;
/** The flags are the page's own pens: marker, red pen, blue pen, manila. */
const FLAG_COLORS = [0xffe566, 0xbf352b, 0x25408a, 0xcfae63, 0xffe566, 0xbf352b] as const;

const CARD_W = 512;
const CARD_H = Math.round((CARD_W * CABINET.labelH) / CABINET.labelW);

function standard(color: number, roughness: number, metalness = 0): MeshStandardMaterial {
  return new MeshStandardMaterial({ color, roughness, metalness });
}

/** The handwriting on a card: the drawer's name small above, its number large below, in the page's own pen face. */
function paintCard(canvas: HTMLCanvasElement, label: string, value: string): void {
  const context = canvas.getContext('2d');
  if (context === null) return;
  const { width, height } = canvas;
  context.clearRect(0, 0, width, height);
  context.fillStyle = '#f8f5ec';
  context.fillRect(0, 0, width, height);
  context.strokeStyle = PALETTE.rule;
  context.lineWidth = 3;
  context.strokeRect(6, 6, width - 12, height - 12);
  context.textAlign = 'center';
  context.textBaseline = 'alphabetic';

  const write = (text: string, start: number, color: string, y: number, limit: number) => {
    let size = start;
    context.fillStyle = color;
    do {
      context.font = `${size}px "Reenie Beanie", cursive`;
      size -= 4;
    } while (context.measureText(text).width > width * limit && size > 14);
    context.fillText(text, width / 2, y);
  };
  write(label, Math.round(height * 0.54), PALETTE.soft, height * 0.4, 0.9);
  write(value, Math.round(height * 0.74), PALETTE.ink, height * 0.93, 0.9);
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
  const camera = new PerspectiveCamera(FOV, 0.3, 0.1, 60);
  scene.add(new HemisphereLight(0xfff6e0, 0x4d493c, 1.3));
  scene.add(new AmbientLight(0xffffff, 0.35));
  const sun = new DirectionalLight(0xffffff, 2.2);
  sun.position.set(-2.8, 3.4, 4.6);
  scene.add(sun);

  const { count, drawerW, drawerH, drawerD, frontT, gap, wall } = CABINET;
  const cabinet = new Group();
  scene.add(cabinet);

  // The carcass: a top, a bottom, the two sides, a back wall and a divider between neighbours.
  const enamel = keep(standard(PALETTE.enamel, 0.62, 0.25));
  const interior = keep(standard(PALETTE.interior, 0.95));
  const plate = (w: number, h: number, d: number, x: number, y: number, z: number, material: Material) => {
    const mesh = new Mesh(keep(new BoxGeometry(w, h, d)), material);
    mesh.position.set(x, y, z);
    return mesh;
  };
  cabinet.add(plate(BODY_W, gap, BODY_D, 0, BODY_H / 2 - gap / 2, 0, enamel));
  cabinet.add(plate(BODY_W, gap, BODY_D, 0, -(BODY_H / 2 - gap / 2), 0, enamel));
  cabinet.add(plate(gap, BODY_H, BODY_D, -(BODY_W / 2 - gap / 2), 0, 0, enamel));
  cabinet.add(plate(gap, BODY_H, BODY_D, BODY_W / 2 - gap / 2, 0, 0, enamel));
  cabinet.add(plate(BODY_W, BODY_H, wall, 0, 0, -BODY_D / 2 + wall / 2, interior));
  for (let i = 0; i < count - 1; i += 1) {
    cabinet.add(plate(drawerW, gap, BODY_D, 0, slotY(i) - drawerH / 2 - gap / 2, 0, enamel));
  }

  const frontGeometry = keep(new RoundedBoxGeometry(drawerW, drawerH, frontT, 2, CABINET.bevelR));
  const trayDepth = drawerD - frontT - wall;
  const trayFloor = keep(new BoxGeometry(drawerW - 2 * wall, wall, trayDepth));
  const traySide = keep(new BoxGeometry(wall, drawerH - 2 * wall, trayDepth));
  const trayBack = keep(new BoxGeometry(drawerW - 4 * wall, drawerH - 2 * wall, wall));
  const handleGeometry = keep(new CylinderGeometry(CABINET.handleR, CABINET.handleR, CABINET.handleW, 14));
  handleGeometry.rotateZ(Math.PI / 2);
  const cardGeometry = keep(new BoxGeometry(CABINET.labelW, CABINET.labelH, CABINET.labelT));
  const flagGeometry = keep(new BoxGeometry(CABINET.flagW, CABINET.flagH, CABINET.flagT));
  const tray = keep(standard(PALETTE.tray, 0.92));
  const brass = keep(standard(PALETTE.brass, 0.36, 0.55));
  const cardEdge = keep(standard(PALETTE.card, 0.9));
  const flagMaterials = FLAG_COLORS.map((color) => keep(standard(color, 0.7)));
  const manila = new Color(PALETTE.manila);
  const manilaLit = new Color(PALETTE.manilaLit);

  interface Flag {
    readonly mesh: Mesh;
    readonly spring: Spring;
  }
  interface Slot {
    readonly group: Group;
    readonly frontMaterial: MeshStandardMaterial;
    readonly cardFace: MeshStandardMaterial;
    readonly cardCanvas: HTMLCanvasElement;
    readonly texture: CanvasTexture;
    readonly flags: Flag[];
    readonly seal: Group | null;
    readonly sealSpring: Spring;
    /** Whether the allowance drawer should be wearing its seal; the spring does the rest. */
    sealOn: boolean;
    readonly pull: Spring;
    readonly glow: Spring;
    readonly pickable: Mesh[];
    open: boolean;
    folders: number;
    holdUntil: number;
    label: string;
    value: string;
  }
  const slots: Slot[] = [];
  const frontZ = BODY_D / 2 - frontT / 2;

  /**
   * The wax seal a donation earns (issue #133): rebuilt from `src/lib/seal.ts`, whose numbers are the model's, so the
   * `.sculta` file in the repository stays the one description of the object. The wax is its profile revolved about the
   * room's Z axis (so the dollop faces whoever is looking) and the ribbon is its outline extruded flat. The stamped ring is
   * in the model and too fine to draw at this size, so the scene leaves it out rather than faking a second shape.
   */
  function buildSeal(): Group {
    const seal = new Group();
    const profile = waxProfile().map((point) => new Vector2(point.r, point.z));
    const wax = new Mesh(new LatheGeometry(profile, 40), standard(PALETTE.sealWax, 0.5));
    // LatheGeometry turns about Y, and the wax's axis is the room's Z, so the face is turned to the room.
    wax.rotation.x = Math.PI / 2;
    seal.add(wax);
    const outline = ribbonOutline();
    const shape = new Shape();
    shape.moveTo(outline[0]?.x ?? 0, outline[0]?.y ?? 0);
    for (const point of outline.slice(1)) shape.lineTo(point.x, point.y);
    shape.closePath();
    const ribbon = new Mesh(
      new ExtrudeGeometry(shape, { depth: SEAL.ribbonT, bevelEnabled: false }),
      standard(PALETTE.sealRibbon, 0.6),
    );
    seal.add(ribbon);
    seal.visible = false;
    return seal;
  }
  const frontFace = BODY_D / 2;

  for (let i = 0; i < count; i += 1) {
    const group = new Group();
    group.position.y = slotY(i);
    const pickable: Mesh[] = [];

    const frontMaterial = keep(standard(PALETTE.manila, 0.82));
    const front = new Mesh(frontGeometry, frontMaterial);
    front.position.z = frontZ;
    group.add(front);
    pickable.push(front);

    const floor = new Mesh(trayFloor, tray);
    floor.position.set(0, -drawerH / 2 + wall * 1.5, frontZ - frontT / 2 - trayDepth / 2);
    group.add(floor);
    for (const side of [-1, 1]) {
      const sideMesh = new Mesh(traySide, tray);
      sideMesh.position.set(side * (drawerW / 2 - wall * 1.5), 0, frontZ - frontT / 2 - trayDepth / 2);
      group.add(sideMesh);
      pickable.push(sideMesh);
    }
    const back = new Mesh(trayBack, tray);
    back.position.set(0, 0, frontZ - frontT / 2 - trayDepth + wall / 2);
    group.add(back);
    // The tray is part of what a person clicks. A drawer that is out shows its mouth, and a ray aimed there enters the tray
    // rather than striking the front, so without this an open drawer picks nothing over most of its own face and the click
    // that opened it cannot shut it. A shut drawer's tray sits inside the carcass where the front hides it, so this changes
    // nothing while it is in.
    pickable.push(floor, back);

    const handle = new Mesh(handleGeometry, brass);
    handle.position.set(0, -drawerH * 0.38, frontFace + 0.03);
    group.add(handle);
    pickable.push(handle);

    const cardCanvas = document.createElement('canvas');
    cardCanvas.width = CARD_W;
    cardCanvas.height = CARD_H;
    const texture = keep(new CanvasTexture(cardCanvas));
    texture.colorSpace = SRGBColorSpace;
    texture.anisotropy = 8;
    const cardFace = keep(
      new MeshStandardMaterial({ map: texture, roughness: 0.9, emissive: 0xffffff, emissiveMap: texture }),
    );
    cardFace.emissiveIntensity = 0;
    // A box takes six materials in the order +x, -x, +y, -y, +z, -z; only the front carries the writing.
    const card = new Mesh(cardGeometry, [cardEdge, cardEdge, cardEdge, cardEdge, cardFace, cardEdge]);
    card.position.set(0, -drawerH * 0.04, frontFace + CABINET.labelT / 2);
    group.add(card);
    pickable.push(card);

    const flags: Flag[] = [];
    for (let j = 0; j < CABINET.flagMax; j += 1) {
      const mesh = new Mesh(flagGeometry, flagMaterials[j % flagMaterials.length] ?? tray);
      mesh.position.set(flagX(j), drawerH * 0.38, frontFace + CABINET.flagT / 2);
      mesh.scale.setScalar(0.0001);
      mesh.visible = false;
      group.add(mesh);
      pickable.push(mesh);
      flags.push({ mesh, spring: { x: 0, v: 0 } });
    }

    cabinet.add(group);
    // Only the allowance drawer wears one.
    const seal = i === ALLOWANCE_SLOT ? buildSeal() : null;
    if (seal !== null) {
      // On the label's face, not the panel's: a seal is pressed onto the card.
      seal.position.set(SEAL_PLACEMENT.x, SEAL_PLACEMENT.y, frontFace + CABINET.labelT + SEAL_PLACEMENT.lift);
      group.add(seal);
    }
    slots.push({
      group,
      seal,
      sealSpring: { x: 0, v: 0 },
      sealOn: false,
      frontMaterial,
      cardFace,
      cardCanvas,
      texture,
      flags,
      // Every drawer starts out and closes one after another, so the cabinet tidies itself as it appears.
      pull: { x: CABINET.pull * INTRO_OUT, v: 0 },
      glow: { x: 0, v: 0 },
      pickable,
      open: false,
      folders: 0,
      holdUntil: 0,
      label: '',
      value: '',
    });
    paintCard(cardCanvas, cardText(''), cardText(''));
    texture.needsUpdate = true;
  }

  const target = { hovered: null as number | null, pressed: null as number | null };
  const leanTarget = { yaw: 0, pitch: 0 };
  const leanYaw: Spring = { x: 0, v: 0 };
  const leanPitch: Spring = { x: 0, v: 0 };
  const raycaster = new Raycaster();
  const pointer = new Vector2();
  let disposed = false;
  let looping = false;
  let last = 0;
  let width = 0;
  let height = 0;
  let introAt: number | null = null;

  const frame = (now: number) => {
    if (disposed) return;
    const seconds = now / 1000;
    const dt = last === 0 ? 0.016 : Math.min(0.05, (now - last) / 1000);
    last = now;
    if (introAt === null) {
      introAt = seconds;
      for (const [i, slot] of slots.entries()) slot.holdUntil = seconds + i * INTRO_STAGGER;
    }
    let moving = false;

    stepSpring(leanYaw, leanTarget.yaw, dt);
    stepSpring(leanPitch, leanTarget.pitch, dt);
    if (!springSettled(leanYaw, leanTarget.yaw) || !springSettled(leanPitch, leanTarget.pitch)) moving = true;
    cabinet.rotation.y = REST_YAW + leanYaw.x;
    cabinet.rotation.x = leanPitch.x;

    for (const [i, slot] of slots.entries()) {
      const hovered = target.hovered === i;
      const pressed = target.pressed === i;
      const goal =
        seconds < slot.holdUntil ? CABINET.pull * INTRO_OUT : pullTarget({ open: slot.open, hovered, pressed });
      stepSpring(slot.pull, goal, dt);
      if (seconds < slot.holdUntil || !springSettled(slot.pull, goal)) moving = true;
      slot.group.position.z = slot.pull.x;

      const glowGoal = slot.open || hovered || pressed ? 1 : 0;
      stepSpring(slot.glow, glowGoal, dt);
      if (!springSettled(slot.glow, glowGoal)) moving = true;

      // The seal lands rather than fades: it grows out of nothing on the one spring, so it reads as pressed on.
      if (slot.seal !== null) {
        const sealGoal = slot.sealOn ? 1 : 0;
        stepSpring(slot.sealSpring, sealGoal, dt);
        if (!springSettled(slot.sealSpring, sealGoal)) moving = true;
        const scale = SEAL_PLACEMENT.scale * Math.max(slot.sealSpring.x, 0);
        slot.seal.visible = scale > 0.001;
        slot.seal.scale.setScalar(scale);
      }
      const lit = Math.min(1, Math.max(0, slot.glow.x));
      slot.frontMaterial.color.lerpColors(manila, manilaLit, lit);
      slot.cardFace.emissiveIntensity = lit * 0.16;

      for (const [j, flag] of slot.flags.entries()) {
        const up = slot.open && j < slot.folders && slot.pull.x > flagThreshold(j);
        const flagGoal = up ? 1 : 0;
        stepSpring(flag.spring, flagGoal, dt);
        if (!springSettled(flag.spring, flagGoal)) moving = true;
        const size = Math.max(0.0001, flag.spring.x);
        flag.mesh.scale.setScalar(size);
        flag.mesh.visible = flag.spring.x > 0.002 || up;
      }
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
    // Fitted for the widest the cabinet ever stands (turned furthest by the pointer, a drawer fully out) and backed off to
    // the plane a pulled drawer reaches: a drawer nearer the camera is drawn larger, and framed any other way an outer
    // one is cut off by the canvas edge.
    const distance = fitDistance(camera.aspect, FOV, frameExtent(REST_YAW + LEAN_YAW)) + BODY_D / 2 + CABINET.pull;
    camera.position.set(0, 0, distance);
    camera.lookAt(0, 0, 0);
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
    setSeal(index, on) {
      const slot = slots[index];
      if (slot === undefined || slot.seal === null || slot.sealOn === on) return;
      slot.sealOn = on;
      wake();
    },
    setOpen(index, open) {
      const slot = slots[index];
      if (slot === undefined || slot.open === open) return;
      slot.open = open;
      wake();
    },
    setHover(index) {
      if (target.hovered === index) return;
      target.hovered = index;
      wake();
    },
    setPress(index) {
      if (target.pressed === index) return;
      target.pressed = index;
      wake();
    },
    setCard(index, label, value) {
      const slot = slots[index];
      if (slot === undefined) return;
      const nextLabel = cardText(label, 10);
      const nextValue = cardText(value);
      if (slot.label === nextLabel && slot.value === nextValue) return;
      const changed = slot.value !== '' && slot.value !== nextValue;
      slot.label = nextLabel;
      slot.value = nextValue;
      paintCard(slot.cardCanvas, nextLabel, nextValue);
      slot.texture.needsUpdate = true;
      // A number that changed under the person's eyes knocks its drawer, once, so it is felt as well as read.
      if (changed) slot.pull.v += 1.6;
      renderer.render(scene, camera);
      wake();
    },
    setFolders(index, folders) {
      const slot = slots[index];
      if (slot === undefined) return;
      const next = Math.max(0, Math.min(CABINET.flagMax, Math.floor(folders)));
      if (slot.folders === next) return;
      slot.folders = next;
      wake();
    },
    lean(dx, dy) {
      const next = leanFor(dx, dy);
      if (leanTarget.yaw === next.yaw && leanTarget.pitch === next.pitch) return;
      leanTarget.yaw = next.yaw;
      leanTarget.pitch = next.pitch;
      wake();
    },
    pick(clientX, clientY) {
      const rect = canvas.getBoundingClientRect();
      if (rect.width === 0 || rect.height === 0) return null;
      pointer.set(((clientX - rect.left) / rect.width) * 2 - 1, -(((clientY - rect.top) / rect.height) * 2 - 1));
      raycaster.setFromCamera(pointer, camera);
      const hit = raycaster.intersectObjects(
        slots.flatMap((slot) => slot.pickable.filter((mesh) => mesh.visible)),
        false,
      )[0];
      if (hit === undefined) return null;
      const index = slots.findIndex((slot) => slot.pickable.includes(hit.object as Mesh));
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
  wake();
  return handle;
}
