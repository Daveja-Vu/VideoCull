import { useEffect, useRef, useState } from 'react';
import { calcThumbGrid } from '../utils';
import './ThumbnailStrip.css';

interface ThumbnailStripProps {
  thumbnails: string[];
  osThumbnail?: string | null;
  compact?: boolean;
  /** Makes every frame a button; receives the frame's index. */
  onFrameClick?: (index: number, event: React.MouseEvent) => void;
  frameTitle?: (index: number) => string | undefined;
}

export default function ThumbnailStrip({ thumbnails, osThumbnail, compact = false, onFrameClick, frameTitle }: ThumbnailStripProps) {
  if (!thumbnails || thumbnails.length === 0) {
    if (osThumbnail) {
      return (
        <div className={`thumb-strip ${compact ? 'thumb-strip-compact' : ''}`}>
          <img
            className={`thumb-img thumb-img-os thumb-img-loaded ${onFrameClick ? 'thumb-img-interactive' : ''}`}
            src={osThumbnail}
            decoding="async"
            draggable={false}
            alt="OS Preview"
            title={frameTitle?.(0)}
            onClick={onFrameClick ? (event) => onFrameClick(0, event) : undefined}
            style={{ gridColumn: 'span 3', gridRow: 'span 2', objectFit: 'cover' }}
          />
        </div>
      );
    }
    return (
      <div
        className={`thumb-strip thumb-strip-placeholder ${compact ? 'thumb-strip-compact' : ''} ${onFrameClick ? 'thumb-img-interactive' : ''}`}
        onClick={onFrameClick ? (event) => onFrameClick(0, event) : undefined}
      >
        <div className="thumb-placeholder-pulse" />
      </div>
    );
  }

  const { cols, rows } = calcThumbGrid(thumbnails.length);

  return (
    <div 
      className={`thumb-strip ${compact ? 'thumb-strip-compact' : ''}`}
      style={{ gridTemplateColumns: `repeat(${cols}, minmax(0, 1fr))`, gridTemplateRows: `repeat(${rows}, minmax(0, 1fr))` }}
    >
      {thumbnails.map((thumb, i) => (
        <FadingThumbImage
          key={thumb}
          src={`thumb://local/${encodeURIComponent(thumb)}`}
          alt={`Frame ${i + 1}`}
          title={frameTitle?.(i)}
          onClick={onFrameClick ? (event) => onFrameClick(i, event) : undefined}
        />
      ))}
    </div>
  );
}

function FadingThumbImage({ src, alt, title, onClick }: { src: string; alt: string; title?: string; onClick?: (event: React.MouseEvent) => void }) {
  const [loaded, setLoaded] = useState(false);
  const imageRef = useRef<HTMLImageElement>(null);

  useEffect(() => {
    const image = imageRef.current;
    if (image?.complete && image.naturalWidth > 0) {
      setLoaded(true);
    }
  }, [src]);

  const image = (
    <img
      ref={imageRef}
      className={`thumb-img ${loaded ? 'thumb-img-loaded' : ''} ${onClick ? 'thumb-img-interactive' : ''}`}
      src={src}
      decoding="async"
      alt={alt}
      title={title}
      draggable={false}
      onClick={onClick}
      onLoad={() => setLoaded(true)}
    />
  );
  if (!onClick) return image;
  return (
    <button type="button" className="thumb-frame-btn" onClick={onClick} title={title} aria-label={`Play from ${alt}`}>
      {image}
    </button>
  );
}
