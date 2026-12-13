/** Download the existing fonts without holding session checks and Home startup
 * behind a third-party stylesheet. The final font families/weights stay intact.
 */
export function activateWebFonts(doc: Document = document) {
  const stylesheet = doc.querySelector<HTMLLinkElement>('#web-fonts');
  if (!stylesheet || stylesheet.media !== 'print') return;
  const activate = () => {
    stylesheet.media = 'all';
    stylesheet.removeEventListener('load', activate);
  };
  stylesheet.addEventListener('load', activate, { once: true });
  // A warm stylesheet may finish before the application bundle executes.
  // Reading .sheet is allowed even when its CSS rules are cross-origin.
  if (stylesheet.sheet) activate();
}
