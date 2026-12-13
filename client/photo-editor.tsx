import { useRef, useState } from "react";
import { Button, ErrorBox, frameStyle, Sheet } from "./ui";
import type { Media, PhotoFrame } from "./types";

const centered = (zoom: number): PhotoFrame => ({ zoom, x: 0, y: 0 });

export function PhotoEditor({ media, busy, error, onClose, onSave }: {
  media: Media;
  busy: boolean;
  error: unknown;
  onClose: () => void;
  onSave: (frame: PhotoFrame, rotation: number) => void;
}) {
  const [ratio, setRatio] = useState(0);
  const [failed, setFailed] = useState(false);
  const [rotation, setRotation] = useState(0);
  const [edited, setEdited] = useState(media.frame);
  const drag = useRef<{ id: number; x: number; y: number } | null>(null);
  const imageRatio = ratio || 3 / 4;
  const aspect = (rotation % 180 ? 1 / imageRatio : imageRatio) / (3 / 4);
  const cover = Math.min(16, Math.max(aspect, 1 / aspect));
  const frame = edited ?? centered(cover);

  // Only the part extending past the frame can be dragged into view.
  function move(x: number, y: number, zoom = frame.zoom) {
    const limit = (offset: number, size: number) => {
      const edge = Math.max(0, (size - 1 / zoom) / 2);
      return Math.max(-edge, Math.min(edge, offset));
    };
    setEdited({ zoom, x: limit(x, Math.min(1, aspect)), y: limit(y, Math.min(1, 1 / aspect)) });
  }

  function rotate(degrees: number) {
    setRotation((rotation + degrees + 360) % 360);
    setEdited(centered(1));
  }

  return <Sheet title="Фото в каталоге" onClose={() => { if (!busy) onClose(); }}>
    <div className="photo-wrap frame-preview" tabIndex={0} role="group" aria-label="Сдвиг фото стрелками или перетаскиванием"
      onPointerDown={e => {
        if (!e.isPrimary || busy || !ratio) return;
        e.currentTarget.setPointerCapture(e.pointerId);
        drag.current = { id: e.pointerId, x: e.clientX, y: e.clientY };
      }}
      onLostPointerCapture={() => { drag.current = null; }}
      onPointerMove={e => {
        const start = drag.current;
        if (!start || start.id !== e.pointerId) return;
        const { width, height } = e.currentTarget.getBoundingClientRect();
        move(frame.x + (e.clientX - start.x) / width / frame.zoom,
          frame.y + (e.clientY - start.y) / height / frame.zoom);
        drag.current = { id: e.pointerId, x: e.clientX, y: e.clientY };
      }}
      onKeyDown={e => {
        if (!e.key.startsWith("Arrow") || busy) return;
        e.preventDefault();
        move(frame.x + (e.key === "ArrowLeft" ? -0.03 : e.key === "ArrowRight" ? 0.03 : 0),
          frame.y + (e.key === "ArrowUp" ? -0.03 : e.key === "ArrowDown" ? 0.03 : 0));
      }}>
      {failed ? <button className="photo-retry" onClick={() => setFailed(false)}>Повторить загрузку фото</button> :
      <img src={media.variants?.["960"] ?? media.url} alt="Кадр для каталога" draggable={false}
        style={frameStyle(frame, rotation)}
        onError={() => setFailed(true)}
        onLoad={e => setRatio((media.width || e.currentTarget.naturalWidth) / (media.height || e.currentTarget.naturalHeight))} />}
    </div>
    <p className="small-text frame-hint">Перетащите фото, чтобы выбрать кадр</p>
    <div className="frame-controls">
      <button className="icon-button" disabled={busy} aria-label="Повернуть влево" onClick={() => rotate(-90)}>↶</button>
      <input type="range" aria-label="Масштаб фото" min={1} max={Math.min(16, Math.max(3, cover * 1.5))}
        step="0.01" value={frame.zoom} disabled={busy}
        onChange={e => move(frame.x, frame.y, e.target.valueAsNumber)} />
      <button className="icon-button" disabled={busy} aria-label="Повернуть вправо" onClick={() => rotate(90)}>↷</button>
    </div>
    <div className="frame-modes">
      <button disabled={busy} aria-pressed={frame.zoom === 1} onClick={() => setEdited(centered(1))}>Целиком</button>
      <button disabled={busy} aria-pressed={cover > 1 && frame.zoom === cover} onClick={() => setEdited(centered(cover))}>Заполнить</button>
    </div>
    <ErrorBox error={error} />
    <Button disabled={busy || !ratio} onClick={() => onSave(frame, rotation)}>
      {busy ? "Сохраняем…" : "Сохранить фото"}
    </Button>
  </Sheet>;
}
