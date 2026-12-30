/**
 * A mensagem veio do iframe do protótipo ou de um iframe dentro dele?
 * Alguns protótipos (ex.: Figma Make publicado em código) mostram as telas num iframe próprio;
 * o SDK de dentro fala direto com o UX Test Lab, então a origem da mensagem é um "neto" do iframe.
 */
export function isFromFrame(source: MessageEventSource | null, frameWindow: Window | null | undefined): boolean {
  if (!source || !frameWindow) return false;
  let w: any = source;
  for (let i = 0; i < 8 && w; i++) {
    if (w === frameWindow) return true;
    try {
      if (w.parent === w) return false;
      w = w.parent;
    } catch {
      return false;
    }
  }
  return false;
}
