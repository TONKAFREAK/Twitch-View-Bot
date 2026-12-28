const readline = require('readline');
const chalk = require('chalk');
const { summarizeSessions } = require('./sessions');
const { TONKA_BANNER } = require('./banner');
const { TerminalSetup } = require('./ui/terminalSetup');

const tonka = TONKA_BANNER;

function printBanner(stream = process.stdout) {
    stream.write(`${chalk.red(tonka)}\n\n`);
}

function printStep(setup, output) {
    if (setup.stage === 'streamer') {
        output.write(`\n${chalk.bold('Choose a streamer')}\n`);
        if (setup.streamers.length) {
            output.write(`${chalk.dim('Recent streamers')}\n`);
            const longest = Math.max(...setup.streamers.map(row => row.channel.length));
            setup.streamers.forEach(({ channel, count }, i) => {
                const total = `${count} ${count === 1 ? 'session' : 'sessions'}`;
                const key = chalk.cyan(('#' + (i + 1)).padEnd(3));
                output.write(`  ${key} ${setup.portraits.badge(channel)} ${channel.padEnd(longest)}  ${chalk.dim(total)}\n`);
            });
        }
        output.write(chalk.dim(setup.streamers.length ? 'Enter a name, link or # from the list.\n' : 'Use a Twitch username or link.\n'));
    } else if (setup.stage === 'count') {
        output.write(`\n${chalk.bold('Set up sessions')}  ${setup.portraits.badge(setup.channel)} twitch.tv/${setup.channel}\n`);
        if (setup.counts.length) {
            const counts = setup.counts.map((n, i) => `${chalk.cyan('#' + (i + 1))} ${n}`);
            output.write(`${chalk.dim('Recent counts')}  ${counts.join('   ')}\n`);
        }
        output.write(chalk.dim('Press Enter for the suggested count or type back to change streamer.\n'));
    } else {
        const total = `${setup.count} ${setup.count === 1 ? 'session' : 'sessions'}`;
        output.write(`\n${chalk.bold('Add proxies')}  ${setup.portraits.badge(setup.channel)} twitch.tv/${setup.channel} · ${total}\n`);
        if (setup.savedProxies.length) output.write(`${chalk.dim('Saved proxies')}  ${setup.savedProxies.join(', ')}\n`);
        const needed = Math.ceil(setup.count / 3);
        const guide = setup.count > 0
            ? `Paste HTTP/SOCKS proxies (comma or space separated). ~${needed} prox${needed === 1 ? 'y' : 'ies'} for ${setup.count} sessions (Twitch counts ~3 per IP).`
            : 'Paste HTTP/SOCKS proxies (comma or space separated) to save for later.';
        output.write(chalk.dim(`${guide}\n`));
        output.write(chalk.dim(`Proxies start these sessions immediately. Enter keeps ${setup.savedProxies.length ? 'saved proxies' : 'direct connection'}; type none for direct; back edits count.\n`));
    }
}

async function promptQuestion(options = {}) {
    const { input = process.stdin, output = process.stdout } = options;
    const setup = await TerminalSetup.open(options);
    await Promise.all(setup.streamers.slice(0, 5).map(row => setup.portraits.load(row.channel)));
    const rl = readline.createInterface({ input, output, crlfDelay: Infinity });
    return await new Promise((resolve) => {
        let finished = false;
        let proxyLines = [];
        let proxyTimer = null;
        const stop = (choice) => {
            if (finished) return;
            finished = true;
            clearTimeout(proxyTimer);
            rl.close();
            resolve(choice ? {
                streamer: choice.channel,
                viewers: choice.count,
                proxies: choice.proxies,
                useGPU: options.useGPU,
            } : null);
        };
        const complete = async (choice) => {
            if (finished) return;
            finished = true;
            clearTimeout(proxyTimer);
            rl.close();
            let remembered = false;
            try {
                remembered = await setup.remember(choice);
            } catch {}
            if (!remembered) output.write(chalk.yellow('Could not save recent choices.\n'));
            resolve({
                streamer: choice.channel,
                viewers: choice.count,
                proxies: choice.proxies,
                useGPU: options.useGPU,
            });
        };
        const prompt = () => {
            if (setup.error) output.write(chalk.red(`${setup.error}\n`));
            else printStep(setup, output);
            let label;
            if (setup.stage === 'streamer') label = chalk.green('Streamer name › ');
            else if (setup.stage === 'count') label = chalk.cyanBright(`Number of sessions [${setup.suggestedCount}] › `);
            else label = chalk.cyanBright(`Proxies [${setup.savedProxies.length ? 'saved' : 'direct'}] › `);
            if (rl.terminal && !rl.closed) {
                rl.setPrompt(label);
                rl.prompt();
            } else {
                output.write(label + '\n');
            }
        };
        const submitLine = async (line) => {
            setup.edit(line);
            const choice = setup.submit();
            if (choice) {
                await complete(choice);
                return;
            }
            // Do not block the prompt loop on portrait lookup; rapid pasted lines
            // must advance through the stage transitions in order.
            if (setup.stage === 'count' && !setup.error) void setup.portraits.load(setup.channel);
            if (!finished) prompt();
        };
        rl.on('SIGINT', () => stop(null));
        rl.on('line', (line) => {
            if (finished) return;
            if (setup.stage === 'proxies') {
                // Buffer rapid lines so pasting a multi-line proxy list in a
                // terminal submits the whole list instead of the first line.
                proxyLines.push(line);
                clearTimeout(proxyTimer);
                proxyTimer = setTimeout(() => {
                    const combined = proxyLines.join(', ');
                    proxyLines = [];
                    if (!finished) void submitLine(combined);
                }, 60);
                return;
            }
            void submitLine(line);
        });
        rl.on('close', () => {
            clearTimeout(proxyTimer);
            if (!finished && proxyLines.length && setup.stage === 'proxies') {
                const combined = proxyLines.join(', ');
                proxyLines = [];
                setup.edit(combined);
                const choice = setup.submit();
                if (choice) {
                    void complete(choice);
                    return;
                }
            }
            stop(null);
        });
        prompt();
    });
}

function printSummary(sessions, streamer, twitchViewerCount) {
    const counts = summarizeSessions(sessions);
    console.log(`\nLatest checks for ${streamer}: ${counts.total} attempted | ${counts.playing} playing | ${counts.unverified} unverified | ${counts.blocked} blocked | ${counts.failed} failed`);
    console.log('Playing means Twitch video advanced across samples. Check Twitch analytics for counted viewers.');
    if (Number.isFinite(twitchViewerCount)) {
        console.log(`Twitch reports ${twitchViewerCount} live viewer(s) for this channel (updates about every 30 seconds).`);
    }
}

function promptExit(sessions, streamer, twitchViewerCount) {
    printSummary(sessions, streamer, twitchViewerCount);
    if (sessions.some((session) => session.submitted)) {
        console.log('Rechecking playback after each 30-second monitoring pause.');
        console.log(chalk.redBright('Press CTRL + C to close the browser and exit.'));
    } else {
        console.log('No sessions were submitted. Closing the browser.');
    }
}

module.exports = { promptQuestion, promptExit, printSummary, printBanner, TONKA_BANNER };
