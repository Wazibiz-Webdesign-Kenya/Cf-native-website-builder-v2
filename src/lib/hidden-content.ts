// Hidden-content measurement (reviewed-edit plan, stage 1). Reads what the
// browser actually RENDERS, so it does not matter which CSS rule hid a block.
// Live evidence 2026-12-01 (build 52e47d99): `.botanical-spine { display:
// none }` hid three whole About sections. The CSS-text gate
// (findHiddenByDefaultRevealRules) only looks at reveal/fade selectors using
// opacity or visibility, so it never examined that rule.

export interface HiddenContentResult {
  violations: number;
  offenders: string[];
}

export interface HiddenContentPage {
  evaluate(script: string): Promise<unknown>;
}

const MAX_OFFENDERS = 8;

/** Scrolls the whole page first so scroll-triggered reveals have fired.
 *  Plain strings, like the rest of the browser adapter: the Worker has no DOM. */
const SCROLL_THROUGH = `(async () => {
  document.documentElement.style.scrollBehavior = "auto";
  const step = Math.max(200, Math.floor(window.innerHeight / 2));
  for (let y = 0, count = 0; y < document.documentElement.scrollHeight && count < 80; y += step, count++) {
    window.scrollTo(0, y);
    await new Promise((resolve) => setTimeout(resolve, 80));
  }
  window.scrollTo(0, 0);
  await new Promise((resolve) => setTimeout(resolve, 900));
  return true;
})()`;

// What is deliberately NOT judged: navigation and header chrome (closed
// menus), anything the markup declares hidden or decorative, live status and
// error messages, dialogs, closed <details>, and screen-reader-only text.
export const MEASURE_HIDDEN_CONTENT = `(() => {
  const EXEMPT = "nav,header,dialog,template,noscript,[hidden],[aria-hidden='true'],[aria-live],[role='status'],[role='alert'],[role='dialog']";
  const CANDIDATES = "main > *, body > section, section, article, figure, img, form, h1, h2, h3, p, ul, ol";
  const viewportWidth = document.documentElement.clientWidth;
  const found = [];

  const hasContent = (element) =>
    element.tagName === "IMG" || element.querySelector("img") !== null || (element.textContent || "").trim().length >= 2;

  const inSidewaysScroller = (element) => {
    for (let current = element.parentElement; current && current !== document.body; current = current.parentElement) {
      const overflow = getComputedStyle(current).overflowX;
      if ((overflow === "auto" || overflow === "scroll") && current.scrollWidth > current.clientWidth + 1) return true;
    }
    return false;
  };

  const reasonHidden = (element) => {
    for (let current = element; current; current = current.parentElement) {
      if (getComputedStyle(current).display === "none") return "display: none";
    }
    if (getComputedStyle(element).visibility !== "visible") return "visibility: hidden";
    const rect = element.getBoundingClientRect();
    // A slide waiting off-screen in a sideways scroller may fade in on swipe.
    const waitingOffscreen = (rect.left >= viewportWidth - 1 || rect.right <= 1) && inSidewaysScroller(element);
    if (!waitingOffscreen) {
      for (let current = element; current; current = current.parentElement) {
        if (Number(getComputedStyle(current).opacity) < 0.05) return "opacity: 0";
      }
    }
    if (rect.width < 2 || rect.height < 2) {
      const style = getComputedStyle(element);
      const screenReaderOnly = style.position === "absolute" && rect.width <= 1 && rect.height <= 1;
      // A wrapper whose children are positioned out of flow has no box of its own.
      const childShows = Array.from(element.querySelectorAll("*")).some((child) => {
        const box = child.getBoundingClientRect();
        return box.width >= 2 && box.height >= 2;
      });
      if (!screenReaderOnly && !childShows) return "no visible size";
    }
    return null;
  };

  for (const element of Array.from(document.body.querySelectorAll(CANDIDATES))) {
    if (element.closest(EXEMPT) || element.closest("details:not([open]) > :not(summary)")) continue;
    if (!hasContent(element)) continue;
    // Report the outermost hidden block only.
    if (found.some((entry) => entry.element.contains(element))) continue;
    const reason = reasonHidden(element);
    if (reason) found.push({ element, reason });
  }

  return found.map(({ element, reason }) => {
    const name = element.id
      ? "#" + element.id
      : element.classList.length > 0
        ? "." + element.classList[0]
        : "";
    const text = (element.textContent || element.getAttribute("alt") || element.getAttribute("src") || "")
      .replace(/\\s+/g, " ").trim().slice(0, 40);
    return element.tagName.toLowerCase() + name + ' "' + text + '" (' + reason + ")";
  });
})()`;

export async function measureHiddenContentOnPage(page: HiddenContentPage): Promise<HiddenContentResult> {
  await page.evaluate(SCROLL_THROUGH);
  const offenders = (await page.evaluate(MEASURE_HIDDEN_CONTENT)) as string[];
  return { violations: offenders.length, offenders: offenders.slice(0, MAX_OFFENDERS) };
}
