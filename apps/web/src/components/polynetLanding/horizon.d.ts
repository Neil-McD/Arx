export function startHorizon(canvas: HTMLCanvasElement, options: {
  hour: "dusk"; mark: HTMLElement; soft: boolean;
  sun: (input: {top: number; view: number; still: boolean}) => {up:number; dim:number};
}): () => void;
