import fs from 'fs';
import { resolveLatestEarnings } from './fiscal';
import { closeBrowser } from './browserUtils';
import { parseTickers } from './parser';

async function testResolution() {
    const tickers = parseTickers(fs.readFileSync('tickers.txt', 'utf8'));

    try {
        for (const ticker of tickers) {
            console.log(`\nTesting ${ticker}...`);
            try {
                // False means do not download
                const data = await resolveLatestEarnings(ticker, false);
                console.log(`Requested ticker: ${ticker}`);
                
                if ((data as any).aliasUsed) {
                    console.log(`User ticker: ${ticker}`);
                    console.log(`Fiscal.ai target: ${data.exchange}-${(data as any).resolvedTicker || data.ticker}`);
                    console.log(`Result: PASS_ALIAS`);
                } else {
                    console.log(`Resolved symbol: ${data.ticker}`);
                    console.log(`Exchange: ${data.exchange}`);
                    console.log(`Company name: ${data.companyName}`);
                    console.log(`Fiscal.ai company URL: ${data.fiscalUrl}`);
                    console.log(`Result: PASS_EXACT`);
                }
            } catch (e: any) {
                let status = 'FAILED';
                if (e.message.includes('TICKER_NOT_FOUND')) status = 'NOT_FOUND';
                if (e.message.includes('TICKER_RESOLUTION_AMBIGUOUS')) status = 'AMBIGUOUS';
                
                console.log(`Requested ticker: ${ticker}`);
                console.log(`Result: ${status}`);
                console.log(`Error: ${e.message}`);
            }
        }
    } finally {
        await closeBrowser();
    }
}

testResolution().catch(console.error);
