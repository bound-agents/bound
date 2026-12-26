const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/** Sender-local instant; nowMsRef fixes the reference year across warm turns and hosts. */
export function formatInstant(
	isoTimestamp: string,
	offsetMinutes?: number,
	nowMsRef?: number,
): string {
	const utc = new Date(isoTimestamp);
	const hasOffset = typeof offsetMinutes === "number" && Number.isFinite(offsetMinutes);
	const d = hasOffset ? new Date(utc.getTime() + (offsetMinutes as number) * 60_000) : utc;
	const month = MONTHS[d.getUTCMonth()];
	const day = d.getUTCDate();
	const hours = String(d.getUTCHours()).padStart(2, "0");
	const minutes = String(d.getUTCMinutes()).padStart(2, "0");
	const suffix = hasOffset ? ` ${formatUtcOffset(offsetMinutes as number)}` : " UTC";
	const currentYear = new Date(nowMsRef ?? Date.now()).getUTCFullYear();
	if (d.getUTCFullYear() !== currentYear) {
		const yearShort = String(d.getUTCFullYear()).slice(-2);
		return `${month} ${day} '${yearShort}, ${hours}:${minutes}${suffix}`;
	}
	return `${month} ${day}, ${hours}:${minutes}${suffix}`;
}

function formatUtcOffset(offsetMinutes: number): string {
	const sign = offsetMinutes < 0 ? "-" : "+";
	const abs = Math.abs(offsetMinutes);
	const hh = String(Math.floor(abs / 60)).padStart(2, "0");
	const mm = String(abs % 60).padStart(2, "0");
	return `UTC${sign}${hh}:${mm}`;
}
