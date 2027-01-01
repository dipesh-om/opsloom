// Dates relative to the day a test runs. The rules engine refuses a later version that starts before today (spec 5.6), so a fixed
// "future" date in a spec rots the day the clock passes it. One clock reading per module load keeps a run that crosses midnight consistent.
const NOW = Date.now();

/** The UTC date `n` days from the run day (negative for the past), as YYYY-MM-DD. */
export const daysFromToday = (n: number): string => new Date(NOW + n * 86_400_000).toISOString().slice(0, 10);
