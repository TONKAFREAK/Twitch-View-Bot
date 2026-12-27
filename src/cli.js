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
    if (!setup.channel) {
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
    } else {
        output.write(`\n${chalk.bold('Set up sessions')}  ${setup.portraits.badge(setup.channel)} twitch.tv/${setup.channel}\n`);
        if (setup.counts.length) {
            const counts = setup.counts.map((n, i) => `${chalk.cyan('#' + (i + 1))} ${n}`);
            output.write(`${chalk.dim('Recent counts')}  ${counts.join('   ')}\n`);
        }
        output.write(chalk.dim('Press Enter for the suggested count or type back to change streamer.\n'));
    }
}

async function promptQuestion(options = {}) {
    const { input = process.stdin, output = process.stdout } = options;
    const setup = await TerminalSetup.open(options);
    await Promise.all(setup.streamers.slice(0, 5).map(row => setup.portraits.load(row.channel)));
    const rl = readline.createInterface({ input, output, crlfDelay: Infinity });
    rl.on('SIGINT', () => rl.close());
    function prompt() {
        if (setup.error) output.write(chalk.red(`${setup.error}\n`));
        else printStep(setup, output);
        const label = setup.channel
            ? chalk.cyanBright(`Number of sessions [${setup.suggestedCount}] › `)
            : chalk.green('Streamer name › ');
        if (rl.terminal && !rl.closed) {
            rl.setPrompt(label);
            rl.prompt();
        } else {
            output.write(label + '\n');
        }
    }
    try {
        prompt();
        for await (const line of rl) {
            setup.edit(line);
            const choice = setup.submit();
            if (choice) {
                if (!await setup.remember(choice)) output.write(chalk.yellow('Could not save recent choices.\n'));
                return { streamer: choice.channel, viewers: choice.count, useGPU: options.useGPU };
            }
            if (setup.channel && !setup.error) await setup.portraits.load(setup.channel);
            prompt();
        }
        return null;
    } finally {
        rl.close();
    }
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
