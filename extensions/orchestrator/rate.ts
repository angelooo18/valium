/**
 * Command Code credit helpers.
 *
 * DeepSeek V4 Flash / V4.1 Flash are billed at half price outside peak hours.
 * Peak is 01:00-04:00 and 06:00-10:00 UTC, Monday to Friday; the weekend is
 * off-peak all day. Nothing here changes billing - it only tells the user.
 */

const PEAK_WINDOWS_UTC: ReadonlyArray<readonly [number, number]> = [
	[1, 4],
	[6, 10],
];

export interface BillingWindow {
	peak: boolean;
	/** Human-readable description of what happens next. */
	next: string;
}

export function deepseekWindow(now: Date = new Date()): BillingWindow {
	const day = now.getUTCDay(); // 0 = Sunday
	const hour = now.getUTCHours() + now.getUTCMinutes() / 60;
	const weekday = day >= 1 && day <= 5;

	if (weekday) {
		for (const [start, end] of PEAK_WINDOWS_UTC) {
			if (hour >= start && hour < end) {
				const minutesLeft = Math.round((end - hour) * 60);
				return { peak: true, next: `peak price, off-peak in ${formatMinutes(minutesLeft)}` };
			}
		}
		for (const [start] of PEAK_WINDOWS_UTC) {
			if (hour < start) {
				const minutesLeft = Math.round((start - hour) * 60);
				return { peak: false, next: `off-peak (half price) for ${formatMinutes(minutesLeft)}` };
			}
		}
	}

	// Weekend, or after the last peak window on a weekday: find the next peak start.
	const nextPeak = nextPeakStart(now);
	return { peak: false, next: `off-peak (half price) until ${nextPeak}` };
}

/** Next peak start, computed directly: no scanning, no allocation. */
function nextPeakStart(now: Date): string {
	const dayMs = 86_400_000;
	const midnight = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
	for (let offset = 0; offset <= 3; offset += 1) {
		const at = midnight + offset * dayMs;
		const day = new Date(at).getUTCDay();
		if (day < 1 || day > 5) continue;
		for (const [start] of PEAK_WINDOWS_UTC) {
			if (at + start * 3_600_000 > now.getTime()) {
				const when = new Date(at + start * 3_600_000);
				return `${pad(when.getUTCHours())}:${pad(when.getUTCMinutes())} UTC`;
			}
		}
	}
	return "the next weekday peak window";
}

function pad(value: number): string {
	return value.toString().padStart(2, "0");
}

function formatMinutes(minutes: number): string {
	if (minutes < 60) return `${minutes}m`;
	const hours = Math.floor(minutes / 60);
	return `${hours}h${(minutes % 60).toString().padStart(2, "0")}m`;
}

/** True when the model id is one whose price depends on the hour. */
export function hasTimeOfDayPricing(provider: string, id: string): boolean {
	return /deepseek/i.test(id) && /flash/i.test(id);
}
