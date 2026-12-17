"use client";

/**
 * The drops map: MapLibre on OpenFreeMap tiles (free, no key). It opens as a slowly turning globe;
 * zooming in flattens it to streets, and close up it tilts to show buildings, with each drop's
 * claim circle drawn around its pin. The same component serves the public map, the claim page
 * (`user` is the phone), the admin wizard (`onPick` places the pin) and the admin's drop page
 * (`heat`: claims already rounded to about 100 m by the server). A drop with a picture shows it as a
 * round pin standing above its spot. A personal sleigh drop (`sleigh`) gets a little sleigh pin and
 * a gold circle of its own.
 */
import type {GeoJSONSource, Map as MlMap, MapMouseEvent} from "maplibre-gl";
import "maplibre-gl/dist/maplibre-gl.css";
import {useEffect, useRef, useState} from "react";

const STYLE = "https://tiles.openfreemap.org/styles/dark";
const CRANBERRY = "#d1184b";
const GOLD = "#e8b84a";
const WATER = "#062b22";

export interface MapPoint {
  readonly id: string;
  readonly lat: number;
  readonly lng: number;
  readonly radiusM?: number;
  readonly title?: string;
  /** Upcoming, paused or ended. */
  readonly dim?: boolean;
  /** The drop's picture, shown as its pin. */
  readonly image?: string | null;
}

export interface FlyTarget {
  readonly lat: number;
  readonly lng: number;
  readonly zoom?: number;
  /** Changes per request, so the same place can be flown to twice. */
  readonly key: number;
}

function ring(lat: number, lng: number, m: number, steps = 64): [number, number][] {
  const dLat = m / 111_320;
  const dLng = m / (111_320 * Math.cos((lat * Math.PI) / 180));
  return Array.from({length: steps + 1}, (_, i) => {
    const a = (i / steps) * 2 * Math.PI;
    return [lng + dLng * Math.cos(a), lat + dLat * Math.sin(a)] as [number, number];
  });
}

const pointsGeo = (ps: readonly MapPoint[]) => ({
  type: "FeatureCollection" as const,
  features: ps.map((p) => ({type: "Feature" as const, properties: {id: p.id, title: p.title ?? "", dim: p.dim === true}, geometry: {type: "Point" as const, coordinates: [p.lng, p.lat]}})),
});

const areasGeo = (ps: readonly MapPoint[]) => ({
  type: "FeatureCollection" as const,
  features: ps
    .filter((p) => (p.radiusM ?? 0) > 0)
    .map((p) => ({type: "Feature" as const, properties: {id: p.id, dim: p.dim === true}, geometry: {type: "Polygon" as const, coordinates: [ring(p.lat, p.lng, p.radiusM!)]}})),
});

const dotsGeo = (ps: readonly {lat: number; lng: number}[]) => ({
  type: "FeatureCollection" as const,
  features: ps.map((h) => ({type: "Feature" as const, properties: {}, geometry: {type: "Point" as const, coordinates: [h.lng, h.lat]}})),
});

const calm = () => typeof window !== "undefined" && window.matchMedia?.("(prefers-reduced-motion: reduce)").matches === true;

export function DropsMap({
  points,
  selected = null,
  onSelect,
  onPick,
  user = null,
  heat,
  fly = null,
  start = "globe",
  className = "h-[60vh] min-h-80",
  label = "Map of Christmas Coin drops",
  sleigh = null,
}: {
  points: readonly MapPoint[];
  selected?: string | null;
  onSelect?: (id: string) => void;
  onPick?: (lat: number, lng: number) => void;
  user?: {lat: number; lng: number} | null;
  heat?: readonly {lat: number; lng: number}[];
  fly?: FlyTarget | null;
  start?: "globe" | {lat: number; lng: number; zoom: number};
  className?: string;
  label?: string;
  /** This person's sleigh drop: its spot and claim circle. */
  sleigh?: {lat: number; lng: number; radiusM: number} | null;
}) {
  const box = useRef<HTMLDivElement>(null);
  const map = useRef<MlMap | null>(null);
  const lib = useRef<typeof import("maplibre-gl") | null>(null);
  // Picture pins: HTML markers, one per drop with a picture (a few hundred at most on a page).
  const pins = useRef(new Map<string, {marker: import("maplibre-gl").Marker; el: HTMLElement; key: string}>());
  const sleighPin = useRef<import("maplibre-gl").Marker | null>(null);
  const [ready, setReady] = useState(false);
  const [failed, setFailed] = useState<string | null>(null);
  const selectRef = useRef(onSelect);
  const pickRef = useRef(onPick);
  useEffect(() => {
    selectRef.current = onSelect;
    pickRef.current = onPick;
  });

  useEffect(() => {
    let cancelled = false;
    let spin = 0;
    let m: MlMap | null = null;
    void import("maplibre-gl")
      .then((mod) => {
        const maplibregl = mod.default;
        if (cancelled || box.current === null) return;
        lib.current = mod;
        const globe = start === "globe";
        try {
          m = new maplibregl.Map({
            container: box.current,
            style: STYLE,
            center: globe ? [10, 30] : [start.lng, start.lat],
            zoom: globe ? 1.6 : start.zoom,
            pitch: globe || start.zoom < 15 ? 0 : 50,
            attributionControl: {compact: true},
            maxPitch: 70,
          });
        } catch (e) {
          setFailed(e instanceof Error && /webgl/i.test(e.message) ? "This browser can't draw the map (WebGL is off). The list still works." : "The map couldn't load. The list still works.");
          return;
        }
        map.current = m;
        if (!window.matchMedia("(pointer: coarse)").matches) m.addControl(new maplibregl.NavigationControl({visualizePitch: true}), "top-right");
        if (typeof ResizeObserver !== "undefined") {
          const ro = new ResizeObserver(() => m?.resize());
          ro.observe(box.current);
          m.on("remove", () => ro.disconnect());
        }
        m.on("error", () => undefined);
        m.on("style.load", () => {
          const mm = m!;
          mm.setProjection({type: "globe"});
          for (const layer of mm.getStyle().layers ?? []) {
            if (layer.type === "fill" && /^water/.test(layer.id)) mm.setPaintProperty(layer.id, "fill-color", WATER);
          }
          mm.setSky({"atmosphere-blend": ["interpolate", ["linear"], ["zoom"], 0, 1, 5, 1, 7, 0]});
          if (mm.getSource("openmaptiles") !== undefined && mm.getLayer("xmas-buildings") === undefined) {
            mm.addLayer({
              id: "xmas-buildings",
              type: "fill-extrusion",
              source: "openmaptiles",
              "source-layer": "building",
              minzoom: 14.5,
              paint: {
                "fill-extrusion-color": "#1e2a25",
                "fill-extrusion-height": ["coalesce", ["get", "render_height"], 8],
                "fill-extrusion-base": ["coalesce", ["get", "render_min_height"], 0],
                "fill-extrusion-opacity": ["interpolate", ["linear"], ["zoom"], 14.5, 0, 15.5, 0.85],
              },
            });
          }
          mm.addSource("areas", {type: "geojson", data: areasGeo([])});
          mm.addLayer({id: "areas-fill", type: "fill", source: "areas", minzoom: 11, paint: {"fill-color": CRANBERRY, "fill-opacity": ["case", ["get", "dim"], 0.08, 0.2]}});
          mm.addLayer({id: "areas-line", type: "line", source: "areas", minzoom: 11, paint: {"line-color": GOLD, "line-width": 1.5, "line-opacity": ["case", ["get", "dim"], 0.4, 0.9]}});
          mm.addSource("heat", {type: "geojson", data: dotsGeo([])});
          mm.addLayer({
            id: "heat",
            type: "heatmap",
            source: "heat",
            paint: {
              "heatmap-radius": ["interpolate", ["linear"], ["zoom"], 10, 12, 16, 40],
              "heatmap-opacity": 0.8,
              "heatmap-color": ["interpolate", ["linear"], ["heatmap-density"], 0, "rgba(209,24,75,0)", 0.3, "rgba(209,24,75,0.5)", 0.7, GOLD, 1, "#ffffff"],
            },
          });
          mm.addSource("drops", {type: "geojson", data: pointsGeo([]), promoteId: "id"});
          mm.addLayer({id: "drops-glow", type: "circle", source: "drops", paint: {"circle-color": GOLD, "circle-radius": ["interpolate", ["linear"], ["zoom"], 1, 9, 12, 18, 17, 28], "circle-blur": 1, "circle-opacity": ["case", ["get", "dim"], 0.2, 0.6]}});
          mm.addLayer({
            id: "drops-dot",
            type: "circle",
            source: "drops",
            paint: {
              "circle-color": ["case", ["get", "dim"], "#55635d", CRANBERRY],
              "circle-radius": ["interpolate", ["linear"], ["zoom"], 1, 4, 12, 7.5, 17, 11],
              "circle-stroke-color": ["case", ["boolean", ["feature-state", "selected"], false], "#ffffff", GOLD],
              "circle-stroke-width": ["case", ["boolean", ["feature-state", "selected"], false], 3, 1.5],
            },
          });
          mm.addSource("sleigh", {type: "geojson", data: areasGeo([])});
          mm.addLayer({id: "sleigh-fill", type: "fill", source: "sleigh", paint: {"fill-color": GOLD, "fill-opacity": 0.22}});
          mm.addLayer({id: "sleigh-line", type: "line", source: "sleigh", paint: {"line-color": GOLD, "line-width": 2.5, "line-dasharray": [2, 1]}});
          mm.addSource("me", {type: "geojson", data: dotsGeo([])});
          mm.addLayer({id: "me", type: "circle", source: "me", paint: {"circle-color": "#ffffff", "circle-radius": 6, "circle-stroke-color": "#2a8a5f", "circle-stroke-width": 3}});
          setReady(true);
        });
        const stop = () => {
          if (spin > 0) cancelAnimationFrame(spin);
          spin = -1;
        };
        m.on("mousedown", stop);
        m.on("touchstart", stop);
        m.on("wheel", stop);
        m.on("click", "drops-dot", (e) => {
          const id = e.features?.[0]?.properties?.["id"];
          if (typeof id === "string") selectRef.current?.(id);
        });
        m.on("mouseenter", "drops-dot", () => (m!.getCanvas().style.cursor = "pointer"));
        m.on("mouseleave", "drops-dot", () => (m!.getCanvas().style.cursor = ""));
        m.on("click", (e: MapMouseEvent) => pickRef.current?.(e.lngLat.lat, e.lngLat.lng));
        if (globe && !calm()) {
          let last = performance.now();
          const turn = (t: number) => {
            if (spin === -1 || m === null) return;
            const dt = t - last;
            last = t;
            if (m.getZoom() < 3 && !m.isMoving()) {
              const c = m.getCenter();
              m.setCenter([c.lng + dt * 0.004, c.lat]);
            }
            spin = requestAnimationFrame(turn);
          };
          spin = requestAnimationFrame(turn);
        }
      })
      .catch(() => setFailed("The map couldn't load. The list still works."));
    return () => {
      cancelled = true;
      if (spin > 0) cancelAnimationFrame(spin);
      for (const pin of pins.current.values()) pin.marker.remove();
      pins.current.clear();
      sleighPin.current?.remove();
      sleighPin.current = null;
      m?.remove();
      map.current = null;
    };
    // Made once; later prop changes go through the effects below.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    const m = map.current;
    const ml = lib.current;
    if (!ready || m === null || ml === null) return;
    const want = new Map(points.filter((p) => p.image).map((p) => [p.id, p]));
    for (const [id, pin] of pins.current) {
      const p = want.get(id);
      if (p === undefined || `${p.image}|${p.dim}` !== pin.key) {
        pin.marker.remove();
        pins.current.delete(id);
      }
    }
    for (const p of want.values()) {
      const had = pins.current.get(p.id);
      if (had !== undefined) {
        had.marker.setLngLat([p.lng, p.lat]);
        continue;
      }
      // A round picture on a short stem, so in the 3D view it stands above the spot.
      const el = document.createElement("button");
      el.type = "button";
      el.title = p.title ?? "Drop";
      el.setAttribute("aria-label", p.title ? `Drop: ${p.title}` : "Drop");
      el.style.cssText = `display:flex;flex-direction:column;align-items:center;background:none;border:0;padding:0;cursor:pointer;opacity:${p.dim ? 0.55 : 1}`;
      const img = document.createElement("img");
      img.src = p.image!;
      img.alt = "";
      img.style.cssText = `width:40px;height:40px;border-radius:9999px;object-fit:cover;border:3px solid ${GOLD};box-shadow:0 0 14px ${CRANBERRY}99;background:#062b22`;
      const stem = document.createElement("span");
      stem.style.cssText = `width:2px;height:10px;background:${GOLD}`;
      el.append(img, stem);
      el.addEventListener("click", (e) => {
        e.stopPropagation();
        selectRef.current?.(p.id);
      });
      const marker = new ml.Marker({element: el, anchor: "bottom"}).setLngLat([p.lng, p.lat]).addTo(m);
      pins.current.set(p.id, {marker, el, key: `${p.image}|${p.dim}`});
    }
    (m.getSource("drops") as GeoJSONSource | undefined)?.setData(pointsGeo(points));
    (m.getSource("areas") as GeoJSONSource | undefined)?.setData(areasGeo(points));
  }, [ready, points]);

  useEffect(() => {
    const m = map.current;
    if (!ready || m === null) return;
    (m.getSource("heat") as GeoJSONSource | undefined)?.setData(dotsGeo(heat ?? []));
  }, [ready, heat]);

  useEffect(() => {
    const m = map.current;
    const ml = lib.current;
    if (!ready || m === null || ml === null) return;
    (m.getSource("sleigh") as GeoJSONSource | undefined)?.setData(areasGeo(sleigh === null ? [] : [{id: "sleigh", ...sleigh}]));
    if (sleigh === null) {
      sleighPin.current?.remove();
      sleighPin.current = null;
      return;
    }
    if (sleighPin.current === null) {
      // A little sleigh on a gold stem: this person's own drop.
      const el = document.createElement("div");
      el.setAttribute("role", "img");
      el.setAttribute("aria-label", "Your sleigh drop");
      el.style.cssText = "display:flex;flex-direction:column;align-items:center;pointer-events:none";
      const badge = document.createElement("span");
      badge.textContent = "🛷";
      badge.style.cssText = `display:flex;align-items:center;justify-content:center;width:44px;height:44px;border-radius:9999px;font-size:26px;background:${CRANBERRY};border:3px solid ${GOLD};box-shadow:0 0 18px ${GOLD}aa`;
      const stem = document.createElement("span");
      stem.style.cssText = `width:2px;height:10px;background:${GOLD}`;
      el.append(badge, stem);
      sleighPin.current = new ml.Marker({element: el, anchor: "bottom"}).setLngLat([sleigh.lng, sleigh.lat]).addTo(m);
    } else sleighPin.current.setLngLat([sleigh.lng, sleigh.lat]);
  }, [ready, sleigh]);

  useEffect(() => {
    const m = map.current;
    if (!ready || m === null) return;
    (m.getSource("me") as GeoJSONSource | undefined)?.setData(dotsGeo(user === null ? [] : [user]));
  }, [ready, user]);

  useEffect(() => {
    const m = map.current;
    if (!ready || m === null) return;
    m.removeFeatureState({source: "drops"});
    for (const [id, pin] of pins.current) {
      const img = pin.el.firstElementChild as HTMLElement | null;
      if (img) img.style.borderColor = id === selected ? "#ffffff" : GOLD;
    }
    if (selected !== null) m.setFeatureState({source: "drops", id: selected}, {selected: true});
  }, [ready, selected, points]);

  useEffect(() => {
    const m = map.current;
    if (!ready || m === null || fly === null) return;
    const zoom = fly.zoom ?? 16.5;
    m.flyTo({center: [fly.lng, fly.lat], zoom, pitch: zoom >= 15 ? 55 : 0, bearing: zoom >= 15 ? -20 : 0, duration: calm() ? 0 : 3_000, essential: true});
  }, [ready, fly]);

  return (
    <div className={`relative overflow-hidden rounded-2xl bg-pine-deep ring-1 ring-white/10 ${className}`}>
      <div ref={box} role="region" aria-label={label} className="h-full w-full" />
      {failed !== null ? <p className="absolute inset-0 flex items-center justify-center p-6 text-center text-sm text-frost/70">{failed}</p> : null}
    </div>
  );
}
