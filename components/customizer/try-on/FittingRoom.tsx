"use client";

import { Suspense, startTransition, use, useEffect, useMemo, useRef, useState } from "react";
import { Canvas, useFrame, useThree } from "@react-three/fiber";
import { ContactShadows, OrbitControls, PerspectiveCamera } from "@react-three/drei";
import * as THREE from "three";
import { Drape, type DrapeCloth } from "@/lib/vendor/three-drape";
import { useCustomizer } from "@/components/customizer/CustomizerProvider";
import { Slider } from "@/components/ui/slider";
import { cn } from "@/lib/utils";
import {
  HEIGHT_RANGE_CM,
  SIZE_CHART,
  SIZE_CHART_IS_SAMPLE,
  WEIGHT_RANGE_KG,
  cutForSize,
} from "@/lib/customizer/try-on/sizes";
import {
  blendPoint,
  blendPositions,
  fitBody,
  parseBodyModel,
  torsoSection,
  type BodyModel,
} from "@/lib/customizer/try-on/body-model";
import { buildShirtPattern, type ShirtPattern } from "@/lib/customizer/try-on/shirt-pattern";
import { drawPrintCanvas } from "./print-texture";

// The 3D Studio's fitting room: the customer's design on a cloth shirt that
// drapes over a male or female mannequin (Anny, see body-model) of their height
// and weight, simulated live with the
// NeDO cloth solver (lib/vendor/three-drape) on WebGPU. It is a preview on top
// of the studio, which stays the place to design and export: the page only
// offers it where WebGPU works (see useWebGpu).

const WEIGHTS_URL = "/try-on/nedo-48.bin";
/** Grid spacing of the shirt in metres; at 3 cm and up a shoulder slipped out through the neck in the demo. */
const SPACING = 0.0215;
/** Simulated seconds to let a newly dressed shirt fall and settle, after which the solver stops. */
const SETTLE_SECONDS = 2.5;
/** Collision margin around the body, and the shirt's own contact radius (from the three-drape demo). */
const BODY_MARGIN = 0.006;
const SHIRT_CONTACT = 0.004;
/** Where the chest is measured, below the shoulder joint, clear of the arms held out level. */
const CHEST_BELOW_ARM = 0.12;
const CLOTH = { density: 0.3, stretchStiffness: 6, areaStiffness: 12, bendStiffness: 1.5e-3, friction: 0.3 };

type Status = "loading" | "fitting" | "ready" | "error";

export function FittingRoom({ onClose }: { onClose: () => void }) {
  const { assets, shirtColor } = useCustomizer();
  const [gender, setGender] = useState<Gender>("male");
  const [size, setSize] = useState("M");
  const [height, setHeight] = useState(170);
  const [weight, setWeight] = useState(65);
  // The sliders move freely; the shirt is re-fitted only when one is let go.
  const [fitted, setFitted] = useState({ height: 170, weight: 65 });
  const [status, setStatus] = useState<Status>("loading");

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && onClose();
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label="Fitting room"
      className="fixed inset-0 z-50 flex flex-col bg-background lg:flex-row"
    >
      <div className="relative h-[55dvh] w-full shrink-0 bg-surface-container-lowest lg:h-full lg:flex-1">
        {status !== "error" ? (
          <Canvas shadows dpr={[1, 2]} frameloop={status === "ready" ? "demand" : "always"} className="!bg-transparent">
            <PerspectiveCamera makeDefault position={[0, 1.25, 2.6]} fov={36} />
            <ambientLight intensity={0.5} />
            <hemisphereLight args={["#ffffff", "#888888", 0.35]} />
            <directionalLight position={[3, 4, 2]} intensity={1.1} castShadow shadow-mapSize={[1024, 1024]} shadow-bias={-0.0001} shadow-normalBias={0.02} />
            <directionalLight position={[-3, 2.5, 1.5]} intensity={0.45} />
            <directionalLight position={[0, 3, -3]} intensity={0.55} />
            <Suspense fallback={null}>
              <Fitting
                gender={gender}
                size={size}
                heightCm={fitted.height}
                weightKg={fitted.weight}
                assets={assets}
                shirtColor={shirtColor}
                onStatus={setStatus}
              />
              <ContactShadows position={[0, 0.001, 0]} opacity={0.4} scale={3} blur={2.4} far={2} resolution={512} />
            </Suspense>
            <OrbitControls makeDefault enablePan={false} minDistance={1} maxDistance={4.5} target={[0, 1.1, 0]} />
          </Canvas>
        ) : (
          <div className="flex h-full items-center justify-center p-8 text-center">
            <p className="max-w-sm text-sm text-on-surface-variant">
              The fitting room couldn&apos;t start on this device. Your design in the studio is safe and unchanged.
            </p>
          </div>
        )}
        <p className="spec pointer-events-none absolute bottom-4 left-1/2 w-full -translate-x-1/2 px-4 text-center text-xs text-on-surface-variant">
          {status === "loading"
            ? "Loading the fitting room…"
            : status === "fitting"
              ? "Fitting the shirt…"
              : status === "ready"
                ? "Drag to look around · Scroll to zoom"
                : ""}
        </p>
      </div>

      <aside className="flex min-h-0 flex-1 flex-col overflow-y-auto border-outline-variant/30 bg-surface-container-low lg:w-[380px] lg:flex-none lg:border-l">
        <header className="flex items-center justify-between gap-3 border-b border-outline-variant/30 px-6 py-5">
          <h2 className="font-headline text-2xl font-bold uppercase leading-none tracking-tight text-on-surface">
            Fitting <span className="text-brand">room</span>
          </h2>
          <button
            type="button"
            onClick={onClose}
            className="flex min-h-10 items-center gap-1.5 border border-outline-variant/60 px-3.5 font-headline text-[13px] font-bold uppercase tracking-[0.14em] text-on-surface-variant transition-colors hover:border-brand hover:text-brand"
          >
            <span className="material-symbols-outlined text-base">close</span>
            Back to studio
          </button>
        </header>

        <div className="space-y-7 px-6 py-6">
          <section>
            <h3 className="spec mb-3 text-accent-ink">Shirt size</h3>
            <div role="group" aria-label="Shirt size" className="grid grid-cols-5 gap-1.5">
              {SIZE_CHART.map((s) => (
                <button
                  key={s.label}
                  type="button"
                  aria-pressed={size === s.label}
                  onClick={() => setSize(s.label)}
                  className={cn(
                    "min-h-11 border font-headline text-sm font-bold transition-colors",
                    size === s.label
                      ? "border-brand bg-brand text-white"
                      : "border-outline-variant/60 text-on-surface hover:border-on-surface",
                  )}
                >
                  {s.label}
                </button>
              ))}
            </div>
          </section>

          <section className="space-y-5">
            <h3 className="spec text-accent-ink">Your body</h3>
            <div role="group" aria-label="Mannequin" className="grid grid-cols-2 gap-1.5">
              {(["male", "female"] as const).map((g) => (
                <button
                  key={g}
                  type="button"
                  aria-pressed={gender === g}
                  // A transition keeps the current mannequin on screen while the other one loads.
                  onClick={() => startTransition(() => setGender(g))}
                  className={cn(
                    "min-h-11 border font-headline text-sm font-bold uppercase tracking-[0.12em] transition-colors",
                    gender === g
                      ? "border-brand bg-brand text-white"
                      : "border-outline-variant/60 text-on-surface hover:border-on-surface",
                  )}
                >
                  {g === "male" ? "Male" : "Female"}
                </button>
              ))}
            </div>
            <BodySlider
              label="Height"
              unit="cm"
              range={HEIGHT_RANGE_CM}
              value={height}
              onChange={setHeight}
              onCommit={(h) => setFitted((f) => ({ ...f, height: h }))}
            />
            <BodySlider
              label="Weight"
              unit="kg"
              range={WEIGHT_RANGE_KG}
              value={weight}
              onChange={setWeight}
              onCommit={(w) => setFitted((f) => ({ ...f, weight: w }))}
            />
          </section>

          <section>
            <h3 className="spec mb-3 text-accent-ink">Size chart (laid flat)</h3>
            <table className="w-full border border-outline-variant/40 bg-surface-container-lowest text-sm">
              <thead>
                <tr className="text-left text-on-surface-variant">
                  <th className="px-3 py-2 font-semibold">Size</th>
                  <th className="px-3 py-2 font-semibold">Width</th>
                  <th className="px-3 py-2 font-semibold">Length</th>
                </tr>
              </thead>
              <tbody>
                {SIZE_CHART.map((s) => (
                  <tr key={s.label} className={cn("border-t border-outline-variant/30", size === s.label && "font-bold text-brand")}>
                    <td className="px-3 py-2">{s.label}</td>
                    <td className="px-3 py-2">{s.widthCm} cm</td>
                    <td className="px-3 py-2">{s.lengthCm} cm</td>
                  </tr>
                ))}
              </tbody>
            </table>
            {SIZE_CHART_IS_SAMPLE && (
              <p className="mt-2 text-xs text-on-surface-variant">
                Sample measurements. Ask us for the exact chart of the shirt you&apos;ll print on.
              </p>
            )}
          </section>

          <p className="border-l-2 border-brand pl-3 text-sm text-on-surface-variant">
            A preview, not an exact fit. Measure a shirt you like and compare it with the chart before you order.
            Prints are shown at their real size.
          </p>
        </div>
      </aside>
    </div>
  );
}

function BodySlider({
  label,
  unit,
  range,
  value,
  onChange,
  onCommit,
}: {
  label: string;
  unit: string;
  range: [number, number];
  value: number;
  onChange: (v: number) => void;
  onCommit: (v: number) => void;
}) {
  return (
    <div>
      <div className="mb-2 flex items-baseline justify-between text-sm">
        <span className="font-semibold text-on-surface">{label}</span>
        <span className="tabular-nums text-on-surface-variant">
          {value} {unit}
        </span>
      </div>
      <Slider
        thumbLabel={label}
        min={range[0]}
        max={range[1]}
        step={1}
        value={[value]}
        onValueChange={([v]) => onChange(v)}
        onValueCommit={([v]) => onCommit(v)}
      />
    </div>
  );
}

type Gender = "male" | "female";

const bodyFiles = new Map<Gender, Promise<BodyModel>>();
/** Each mannequin is fetched once per page; React's use() suspends on the same promise. */
function loadBody(gender: Gender) {
  let file = bodyFiles.get(gender);
  if (!file) {
    file = fetch(`/try-on/body-${gender}.bin`).then((r) => {
      if (!r.ok) throw new Error(`Body model: HTTP ${r.status}`);
      return r.arrayBuffer().then(parseBodyModel);
    });
    file.catch(() => bodyFiles.delete(gender)); // let a later visit retry
    bodyFiles.set(gender, file);
  }
  return file;
}

/**
 * Rests the pinned shoulder-seam vertices on the shoulders: each goes 12 mm above the highest
 * point of the upper trunk within 2.5 cm of it (from the three-drape demo; left free, the shirt
 * slid off a shoulder).
 */
function hangOnShoulders(pattern: ShirtPattern, positions: Float32Array, upper: Uint8Array, armY: number) {
  for (const v of pattern.hung) {
    let highest = -Infinity;
    for (let i = 0; i < upper.length; i++) {
      if (!upper[i]) continue;
      const dx = positions[3 * i] - pattern.worn[3 * v];
      const dz = positions[3 * i + 2] - pattern.worn[3 * v + 2];
      if (dx * dx + dz * dz < 0.025 ** 2) highest = Math.max(highest, positions[3 * i + 1]);
    }
    if (highest > 0) pattern.worn[3 * v + 1] = Math.min(highest, armY + 0.06) + 0.012;
  }
}

/** Resolves once no step is running: waits again if another started meanwhile. */
async function betweenSteps(stepping: { current: Promise<void> }) {
  for (;;) {
    const step = stepping.current;
    await step.catch(() => {});
    if (step === stepping.current) return;
  }
}

function Fitting({
  gender,
  size,
  heightCm,
  weightKg,
  assets,
  shirtColor,
  onStatus,
}: {
  gender: Gender;
  size: string;
  heightCm: number;
  weightKg: number;
  assets: ReturnType<typeof useCustomizer>["assets"];
  shirtColor: string;
  onStatus: (s: Status) => void;
}) {
  const model = use(loadBody(gender));
  const scene = useThree((s) => s.scene);
  const invalidate = useThree((s) => s.invalidate);
  const [drape, setDrape] = useState<Drape | null>(null);
  const [pattern, setPattern] = useState<ShirtPattern | null>(null);
  const cloth = useRef<{ cloth: DrapeCloth; mesh: THREE.Mesh } | null>(null);
  const settleLeft = useRef(0);
  // The step in flight: a shirt is only removed between steps, never while one runs on it.
  const stepping = useRef<Promise<void>>(Promise.resolve());
  const material = useMemo(
    // alphaTest: the print texture cuts the smooth neckline out of the grid-cut cloth.
    () => new THREE.MeshStandardMaterial({ color: "#ffffff", roughness: 0.85, side: THREE.DoubleSide, alphaTest: 0.5 }),
    [],
  );
  // A plain mannequin finish, so the shirt is what stands out.
  const body = useMemo(() => {
    const mesh = new THREE.Mesh(
      new THREE.BufferGeometry(),
      new THREE.MeshStandardMaterial({ color: "#cdc6bd", roughness: 0.6 }),
    );
    // No shadows on itself: on a mesh this coarse they show as blotchy facets.
    mesh.castShadow = true;
    mesh.frustumCulled = false;
    return mesh;
  }, []);

  // One solver for the room's lifetime, with the mannequin as its collider.
  useEffect(() => {
    let live = true;
    let made: Drape | null = null;
    Drape.create({
      weights: WEIGHTS_URL,
      backend: "webgpu",
      // The three-drape demo's settings for a dressed character: fewer, cheaper substeps
      // than the network was trained at, with damping so a settled shirt stays still.
      params: { dt: 1 / 180, iterations: 5, damping: 0.9, velocitySmoothing: 0.045, windDrag: 1, selfContact: false },
    })
      .then((d) => {
        if (!live) return d.dispose();
        made = d;
        d.addMesh(body, { margin: BODY_MARGIN });
        setDrape(d);
      })
      .catch(() => live && onStatus("error"));
    return () => {
      live = false;
      if (cloth.current) {
        scene.remove(cloth.current.mesh);
        cloth.current.mesh.geometry.dispose();
        cloth.current = null;
      }
      made?.dispose();
    };
  }, [body, scene, onStatus]);

  // Re-dress the mannequin whenever the size or the body changes.
  useEffect(() => {
    if (!drape) return;
    let live = true;
    const params = fitBody(model, heightCm, weightKg);
    const positions = blendPositions(model, params);
    const arm = blendPoint(model, model.arm, params);
    // The pattern wraps around x = z = 0: centre the chest there.
    const chest = torsoSection(positions, arm[1] - CHEST_BELOW_ARM);
    for (let i = 2; i < positions.length; i += 3) positions[i] -= chest.centerZ;
    arm[2] -= chest.centerZ;

    const geometry = body.geometry;
    const current = geometry.getAttribute("position");
    if (current && current.count === model.vertexCount && geometry.getIndex()?.count === model.index.length) {
      (current.array as Float32Array).set(positions);
      current.needsUpdate = true;
    } else {
      geometry.setAttribute("position", new THREE.BufferAttribute(positions, 3));
      geometry.setIndex(new THREE.BufferAttribute(model.index, 1));
    }
    geometry.computeVertexNormals();
    geometry.computeBoundingSphere();
    // The body was changed by hand: the collider takes the new shape as where it stands.
    drape.placeColliders();

    const next = buildShirtPattern({
      cut: cutForSize(size),
      spacing: SPACING,
      arm: { y: arm[1], z: arm[2] },
      chest: { x: chest.halfX, z: chest.halfZ },
    });
    hangOnShoulders(next, positions, model.upper, arm[1]);

    const shirt = new THREE.BufferGeometry();
    shirt.setAttribute("position", new THREE.BufferAttribute(Float32Array.from(next.rest), 3));
    shirt.setAttribute("uv", new THREE.BufferAttribute(next.uv, 2));
    shirt.setIndex(new THREE.BufferAttribute(next.index, 1));
    shirt.computeVertexNormals();
    const mesh = new THREE.Mesh(shirt, material);
    mesh.castShadow = true;
    mesh.receiveShadow = true;
    mesh.frustumCulled = false;
    mesh.visible = false;

    onStatus("fitting");
    drape
      .addCloth(mesh, {
        pin: next.hung,
        material: CLOTH,
        contactRadius: SHIRT_CONTACT,
        start: { positions: next.worn },
      })
      .then(async (made) => {
        await betweenSteps(stepping);
        if (!live) {
          drape.removeCloth(made);
          shirt.dispose();
          return;
        }
        if (cloth.current) {
          drape.removeCloth(cloth.current.cloth);
          scene.remove(cloth.current.mesh);
          cloth.current.mesh.geometry.dispose();
        }
        mesh.visible = true;
        scene.add(mesh);
        cloth.current = { cloth: made, mesh };
        settleLeft.current = SETTLE_SECONDS;
        setPattern(next);
        invalidate();
      })
      .catch((e) => {
        console.warn("Fitting room:", e);
        if (live) onStatus("error");
      });
    return () => {
      live = false;
    };
  }, [drape, model, size, heightCm, weightKg, body, material, scene, invalidate, onStatus]);

  // The print follows the design and the pattern's size (the texture is in pattern metres).
  useEffect(() => {
    if (!pattern) return;
    let live = true;
    drawPrintCanvas(assets, shirtColor, pattern).then((canvas) => {
      if (!live) return;
      const texture = new THREE.CanvasTexture(canvas);
      texture.colorSpace = THREE.SRGBColorSpace;
      texture.anisotropy = 8;
      material.map?.dispose();
      material.map = texture;
      material.needsUpdate = true;
      invalidate();
    });
    return () => {
      live = false;
    };
  }, [assets, shirtColor, pattern, material, invalidate]);

  useEffect(
    () => () => {
      material.map?.dispose();
      material.dispose();
      body.geometry.dispose();
      (body.material as THREE.Material).dispose();
    },
    [material, body],
  );

  useFrame(() => {
    if (!drape || !cloth.current || settleLeft.current <= 0) return;
    // Fixed steps, not frame time: a slow phone settles the shirt in more frames, not worse.
    stepping.current = drape.step(1 / 60);
    stepping.current.catch((e) => {
      console.warn("Fitting room:", e);
      onStatus("error");
    });
    settleLeft.current -= 1 / 60;
    if (settleLeft.current <= 0) onStatus("ready");
  });

  return <primitive object={body} />;
}
