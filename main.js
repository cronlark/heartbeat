'use strict';

require('./src/run').main().then(code => { process.exitCode = code; });
