"use client";
import { useEffect, useRef, useState } from "react";
import type { DeskPath } from "./desk-types";
import { BOX, colorOf, fullName, mapLayout } from "./desk-view";

const MIDDLE = BOX.height / 2;
type Point = { x: number; y: number };

// From a sub path to its main path, with square corners.
const belongs = (sub: Point, main: Point) => {
  const from = main.x + BOX.width;
  return `M${from} ${main.y + MIDDLE}H${(from + sub.x) / 2}V${sub.y + MIDDLE}H${sub.x}`;
};
// A curve that ends in an arrow at the right side of the path that is read. A mix reads leftwards; others bend around the right.
const looks = (reader: Point, read: Point, isMix: boolean) => {
  const from = isMix ? reader.x : reader.x + BOX.width + 3;
  const to = read.x + BOX.width + 6;
  const [a, b] = isMix ? [from - 40, to + 40] : [Math.max(from, to) + 46, Math.max(from, to) + 46];
  return `M${from} ${reader.y + MIDDLE}C${a} ${reader.y + MIDDLE} ${b} ${read.y + MIDDLE} ${to} ${read.y + MIDDLE}`;
};

// Every active path at once: what belongs where, and what reads what.
export function PathMap({ paths, currentId, onOpen }: { paths: DeskPath[]; currentId: string | null; onOpen: (id: string) => void }) {
  const pane = useRef<HTMLDivElement>(null);
  const [room, setRoom] = useState(0);
  useEffect(() => {
    const watch = new ResizeObserver(([entry]) => setRoom(entry.contentRect.width));
    if (pane.current) watch.observe(pane.current);
    return () => watch.disconnect();
  }, []);
  const { width, height, boxes, lines } = mapLayout(paths);
  const at = new Map(boxes.map(b => [b.id, b]));
  // Shrinks to fit the pane, but never so far that names become hard to read.
  const zoom = Math.max(0.7, Math.min(1.15, room / width));
  return (
    <>
      <div ref={pane} className="desk-map">
        <div className="desk-map-in" style={{ width, height, zoom }}>
          <svg width={width} height={height} aria-hidden="true">
            <defs><marker id="desk-arrow" viewBox="0 0 8 8" refX="7" refY="4" markerWidth="8" markerHeight="8" orient="auto"><path d="M0 0L8 4L0 8z" /></marker></defs>
            {lines.map(({ from, to, kind }) => (
              <path key={`${from} ${to} ${kind}`} className={`is-${kind}`} markerEnd={kind === "looks" ? "url(#desk-arrow)" : undefined}
                d={kind === "belongs" ? belongs(at.get(from)!, at.get(to)!) : looks(at.get(from)!, at.get(to)!, paths.find(p => p.id === from)?.kind === "mix")} />
            ))}
          </svg>
          {paths.filter(p => at.has(p.id)).map(p => (
            <button key={p.id} type="button" className="desk-box" style={{ left: at.get(p.id)!.x, top: at.get(p.id)!.y, ...BOX }} title={fullName(p, paths)}
              aria-current={p.id === currentId ? "page" : undefined} onClick={() => onOpen(p.id)}>
              <span className="desk-dot" style={{ background: colorOf(p) }} aria-hidden="true" /><span>{p.name}</span>
            </button>
          ))}
        </div>
      </div>
      <p className="desk-legend"><span><i /> belongs to</span><span><i className="is-looks" /> looks at, read-only</span><span>Click a box to open its chat</span></p>
    </>
  );
}
