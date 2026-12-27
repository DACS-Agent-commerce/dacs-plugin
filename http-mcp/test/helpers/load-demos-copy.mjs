// Load the SDK copy with its own module cache and loader hooks.
const { loadNodeDemos } = await import(process.argv[2]);
console.log(await loadNodeDemos().then(() => 'loaded', error => error.code));
