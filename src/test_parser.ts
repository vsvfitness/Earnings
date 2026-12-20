import { parseTickers } from './parser';

function test() {
    const input = `AAPL, GOOG\nNVDA\nAAPL`;
    const expected = ['AAPL', 'GOOG', 'NVDA'];
    
    const output = parseTickers(input);
    
    let pass = true;
    if (output.length !== expected.length) {
        pass = false;
    } else {
        for (let i = 0; i < expected.length; i++) {
            if (output[i] !== expected[i]) {
                pass = false;
                break;
            }
        }
    }
    
    console.log(`Input:\n${input}\n`);
    console.log(`Output:`);
    output.forEach(t => console.log(t));
    
    if (pass) {
        console.log(`\nResult: PASS`);
    } else {
        console.log(`\nResult: FAIL`);
        console.log(`Expected: ${expected}`);
        console.log(`Got: ${output}`);
    }
}

test();
