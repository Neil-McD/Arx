import { Download } from "lucide-react";
import { useEffect } from "react";
import type { Dispatch, SetStateAction } from "react";

type LightboxImage = {
  id?: string;
  url: string;
  previewUrl?: string;
  fullUrl?: string;
  name: string;
};

type WebCommunityChatLightboxModalProps = {
  isOpen: boolean;
  images: LightboxImage[];
  index: number;
  setIndex: Dispatch<SetStateAction<number>>;
  onClose: () => void;
};

export function WebCommunityChatLightboxModal(props: WebCommunityChatLightboxModalProps) {
  const { isOpen, images, index, setIndex, onClose } = props;
  const total = images.length;

  useEffect(() => {
    if (!isOpen || total === 0) return;
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        onClose();
        return;
      }
      if (total <= 1) return;
      if (event.key === "ArrowLeft") {
        event.preventDefault();
        event.stopPropagation();
        setIndex((prev) => (prev - 1 + total) % total);
      }
      if (event.key === "ArrowRight") {
        event.preventDefault();
        event.stopPropagation();
        setIndex((prev) => (prev + 1) % total);
      }
    };
    document.addEventListener("keydown", handleKeyDown, true);
    return () => document.removeEventListener("keydown", handleKeyDown, true);
  }, [isOpen, onClose, setIndex, total]);

  if (!isOpen || total === 0) return null;

  const activeIndex = Math.min(Math.max(index, 0), total - 1);
  const active =
    images[activeIndex] ?? null;
  if (!active) return null;
  const activeUrl = active.fullUrl || active.url;

  return (
    <div
      className="modal-overlay lightbox-overlay"
      role="dialog"
      aria-modal="true"
      aria-label={active.name || "Image preview"}
      onClick={onClose}
    >
      <div className="modal lightbox-modal">
        <a
          className="lightbox-download"
          href={activeUrl}
          download={active.name || "image"}
          target="_blank"
          rel="noopener noreferrer"
          onClick={(event) => event.stopPropagation()}
          title="Download image"
          aria-label={`Download ${active.name || "image"}`}
        >
          <Download size={16} aria-hidden="true" />
        </a>
        <button
          className="lightbox-close"
          type="button"
          onClick={(event) => {
            event.stopPropagation();
            onClose();
          }}
          title="Close"
          aria-label="Close"
        >
          ×
        </button>
        {total > 1 && (
          <>
            <button
              className="lightbox-nav prev"
              type="button"
              onClick={(event) => {
                event.stopPropagation();
                setIndex((prev) => (prev - 1 + total) % total);
              }}
              title="Previous"
              aria-label="Previous"
            >
              ‹
            </button>
            <button
              className="lightbox-nav next"
              type="button"
              onClick={(event) => {
                event.stopPropagation();
                setIndex((prev) => (prev + 1) % total);
              }}
              title="Next"
              aria-label="Next"
            >
              ›
            </button>
            <div
              className="lightbox-counter"
              aria-hidden="true"
              onClick={(event) => event.stopPropagation()}
            >
              {activeIndex + 1}/{total}
            </div>
          </>
        )}
        <div className="lightbox-caption">
          <span onClick={(event) => event.stopPropagation()}>{active.name}</span>
        </div>
        <div className="lightbox-body">
          <img
            src={activeUrl}
            alt={active.name}
            onClick={(event) => event.stopPropagation()}
          />
        </div>
      </div>
    </div>
  );
}
