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

function nextPeakStart(now: Date): string {
	const probe = new Date(now.getTime());
	for (let i = 0; i < 8 * 24 * 60; i += 15) {
		probe.setTime(now.getTime() + i * 60_000);
		const day = probe.getUTCDay();
		if (day < 1 || day > 5) continue;
		const hour = probe.getUTCHours() + probe.getUTCMinutes() / 60;
		for (const [start] of PEAK_WINDOWS_UTC) {
			if (hour >= start && hour < start + 0.25) {
				return `${pad(probe.getUTCHours())}:${pad(probe.getUTCMinutes())} UTC`;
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
