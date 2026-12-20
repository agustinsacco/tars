export const localZone = Intl.DateTimeFormat().resolvedOptions().timeZone;
export function wallTime(instant: Date, zone: string) {
    const parts = new Intl.DateTimeFormat('en-CA', {
        timeZone: zone,
        hourCycle: 'h23',
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
        hour: '2-digit',
        minute: '2-digit'
    }).formatToParts(instant);
    const field = (name: string) => parts.find((p) => p.type === name)!.value;
    return `${field('year')}-${field('month')}-${field('day')}T${field('hour')}:${field('minute')}`;
}
/** Try offsets on both sides of the selected day. Repeated local hours use the first instant. */
export function instantFor(local: string, zone: string) {
    const naive = Date.parse(`${local}Z`);
    if (!Number.isFinite(naive)) return null;
    const day = 86400000,
        candidates = [];
    for (const test of [naive - day, naive, naive + day]) {
        const offset = Date.parse(`${wallTime(new Date(test), zone)}Z`) - test;
        const instant = new Date(naive - offset);
        if (wallTime(instant, zone) === local) candidates.push(instant.toISOString());
    }
    return candidates.sort()[0] || null;
}
export function dayAt(day: string, offset: number) {
    const date = new Date(day);
    date.setUTCDate(date.getUTCDate() + offset);
    return date.toISOString().slice(0, 10);
}
export function daysFor(day: string, month: boolean) {
    const anchor = month ? `${day.slice(0, 7)}-01` : day;
    const back = (new Date(anchor).getUTCDay() + 6) % 7;
    const start = dayAt(anchor, -back);
    return Array.from({ length: month ? 42 : 7 }, (_, i) => dayAt(start, i));
}
