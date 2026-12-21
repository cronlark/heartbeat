'use strict';

require('./src/run').post().then(code => { process.exitCode = code; });
