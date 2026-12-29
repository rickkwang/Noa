// The whole app's zoom steps, in percent. The View menu walks them and Settings lists them.
const ZOOM_STEPS = [90, 100, 110, 125, 150];

// Chromium stores zoom as a level, so a factor read back is only close to the one set.
const toPercent = (factor) => Math.round(factor * 100);

/** The next step up (1) or down (-1), also from a percent between steps; the end steps stay put. */
function stepZoom(percent, direction) {
  return direction > 0
    ? ZOOM_STEPS.find((step) => step > percent) ?? ZOOM_STEPS[ZOOM_STEPS.length - 1]
    : ZOOM_STEPS.findLast((step) => step < percent) ?? ZOOM_STEPS[0];
}

module.exports = { ZOOM_STEPS, toPercent, stepZoom };
