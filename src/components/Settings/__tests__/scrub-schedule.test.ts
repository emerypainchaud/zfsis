import { describe, expect, it } from 'vitest';
import { formatScrubSchedule } from '../SettingsPanel';

// The quiet inline confirmation on the Scrub Schedule card is the only string on
// the panel assembled from two numbers, so it is the only one that can be wrong
// in a way nobody notices - a schedule that reads "3:00" next to a 24h picker,
// or a day index off the end of the array rendering "undefined at 03:00".
describe('formatScrubSchedule', () => {
  it('names the day and pads the hour to two digits', () => {
    expect(formatScrubSchedule(0, 3)).toBe('Sunday at 03:00');
    expect(formatScrubSchedule(6, 23)).toBe('Saturday at 23:00');
    expect(formatScrubSchedule(3, 0)).toBe('Wednesday at 00:00');
  });

  it('falls back to Sunday rather than rendering "undefined" for an out-of-range day', () => {
    expect(formatScrubSchedule(7, 3)).toBe('Sunday at 03:00');
    expect(formatScrubSchedule(-1, 3)).toBe('Sunday at 03:00');
  });
});
