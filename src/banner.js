// Original TONKA terminal banner (shown by both terminal interfaces).
const TONKA_BANNER = `
\t\t\t  ▄▄▄█████▓ ▒█████   ███▄    █  ██ ▄█▀▄▄▄         
\t\t\t  ▓  ██▒ ▓▒▒██▒  ██▒ ██ ▀█   █  ██▄█▒▒████▄       
\t\t\t  ▒ ▓██░ ▒░▒██░  ██▒▓██  ▀█ ██▒▓███▄░▒██  ▀█▄     
\t\t\t  ░ ▓██▓ ░ ▒██   ██░▓██▒  ▐▌██▒▓██ █▄░██▄▄▄▄██    
\t\t\t    ▒██▒ ░ ░ ████▓▒░▒██░   ▓██░▒██▒ █▄▓█   ▓██▒   
\t\t\t    ▒ ░░   ░ ▒░▒░▒░ ░ ▒░   ▒ ▒ ▒ ▒▒ ▓▒▒▒   ▓▒█░   
\t\t\t      ░      ░ ▒ ▒░ ░ ░░   ░ ▒░░ ░▒ ▒░ ▒   ▒▒ ░   
\t\t\t    ░      ░ ░ ░ ▒     ░   ░ ░ ░ ░░ ░  ░   ▒      
\t\t\t               ░ ░           ░ ░  ░        ░  ░   
\tIf you encounter any issues with the code, feel free to join my Discord for support.
\t\t\t\t   https://discord.gg/HVpmQWMs8F`;

// Tabs expanded to stable spaces so the art stays aligned inside full-screen frames.
const BANNER_LINES = TONKA_BANNER.replace(/^\n+|\n+$/g, '')
    .split('\n')
    .map((line) => line.replace(/\t/g, '    ').replace(/\s+$/, ''));

module.exports = { TONKA_BANNER, BANNER_LINES };
