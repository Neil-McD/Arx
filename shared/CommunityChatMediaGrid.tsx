import { useState } from "react";
import { clampedMediaAspectRatio } from "./protectedImageCache";

export type CommunityChatMediaImage = {
  id?: string;
  url: string;
  previewUrl?: string;
  fullUrl?: string;
  name: string;
  width?: number | null;
  height?: number | null;
};

type CommunityChatMediaGridProps = {
  images: CommunityChatMediaImage[];
  onOpenImage: (images: CommunityChatMediaImage[], index: number) => void;
  className?: string;
  maxVisible?: number;
};

export function CommunityChatMediaGrid({
  images,
  onOpenImage,
  className = "",
  maxVisible = Number.POSITIVE_INFINITY,
}: CommunityChatMediaGridProps) {
  const [failedKeys, setFailedKeys] = useState<Record<string, number>>({});
  const [retryCountByKey, setRetryCountByKey] = useState<Record<string, number>>({});

  if (!images || images.length === 0) return null;

  const clampedMaxVisible = Math.max(1, maxVisible);
  const visibleCount = Math.min(images.length, clampedMaxVisible);
  const rootClassName = `chat-media-grid count-${Math.min(visibleCount, 4)}${className ? ` ${className}` : ""}`;
  const visibleImages = images.slice(0, clampedMaxVisible);

  return (
    <div className={rootClassName}>
      {visibleImages.map((img, idx) => {
        const key = img.id || `${idx}-${img.fullUrl || img.url}`;
        const retryCount = retryCountByKey[key] ?? 0;
        const isFailed = failedKeys[key] === retryCount;
        const aspectRatio = visibleCount === 1 ? clampedMediaAspectRatio(img.width, img.height) : undefined;
        const itemStyle = aspectRatio ? { aspectRatio } : undefined;
        if (isFailed) {
          return (
            <button
              key={key}
              type="button"
              className="chat-media-item chat-media-item-error"
              style={itemStyle}
              title={img.name}
              onClick={() => {
                setRetryCountByKey((prev) => ({ ...prev, [key]: retryCount + 1 }));
              }}
            >
              <strong>{img.name}</strong>
              <span>Couldn&apos;t load image · Tap to retry</span>
            </button>
          );
        }
        const src = img.previewUrl || img.url;
        return (
          <button
            key={key}
            type="button"
            className="chat-media-item"
            style={itemStyle}
            onClick={() => onOpenImage(images, idx)}
            title={img.name}
            aria-label={img.name}
          >
            <img
              key={retryCount}
              src={src}
              alt={img.name}
              width={img.width ?? undefined}
              height={img.height ?? undefined}
              loading="lazy"
              decoding="async"
              onError={() => setFailedKeys((prev) => ({ ...prev, [key]: retryCount }))}
            />
            {idx === clampedMaxVisible - 1 && images.length > clampedMaxVisible && (
              <div className="chat-media-more">+{images.length - clampedMaxVisible}</div>
            )}
          </button>
        );
      })}
    </div>
  );
}
