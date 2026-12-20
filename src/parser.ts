export function parseTickers(raw: string): string[] {
    const lines = raw.split(/\r?\n/);
    const result: string[] = [];
    const seen = new Set<string>();

    for (const line of lines) {
        // Strip out comments
        const noComment = line.split('#')[0];
        // Split by commas
        const parts = noComment.split(',');
        
        for (const part of parts) {
            const ticker = part.trim().toUpperCase();
            if (ticker.length > 0 && !seen.has(ticker)) {
                seen.add(ticker);
                result.push(ticker);
            }
        }
    }

    return result;
}
