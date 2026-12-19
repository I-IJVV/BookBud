const fs = require('node:fs');
fs.mkdirSync('vendor', { recursive: true });
for (const [src,dest] of [['dist/echarts.min.js','echarts.min.js'],['LICENSE','ECHARTS-LICENSE']])
  fs.copyFileSync('node_modules/echarts/'+src,'vendor/'+dest);
