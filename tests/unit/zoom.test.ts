import { describe, expect, it } from 'vitest';
import { ZOOM_STEPS, stepZoom, toPercent } from '../../electron/zoom.cjs';

describe('app zoom steps', () => {
  it('walks one step at a time and stops at the ends', () => {
    expect(stepZoom(100, 1)).toBe(110);
    expect(stepZoom(100, -1)).toBe(90);
    expect(stepZoom(150, 1)).toBe(150);
    expect(stepZoom(90, -1)).toBe(90);
  });

  it('moves a zoom saved between steps, or beyond them, onto a step', () => {
    expect(stepZoom(91, -1)).toBe(90);
    expect(stepZoom(91, 1)).toBe(100);
    expect(stepZoom(50, 1)).toBe(90);
    expect(stepZoom(300, -1)).toBe(150);
  });

  it('reads a stored zoom level back as the step it was set to', () => {
    for (const step of ZOOM_STEPS) {
      const level = Math.log(step / 100) / Math.log(1.2);
      expect(toPercent(1.2 ** level)).toBe(step);
    }
  });
});
