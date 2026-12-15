'use strict';

const axios = require('axios');
const http = require('http');
const https = require('https');

const livekitAxios = axios.create({
  httpAgent: new http.Agent({ keepAlive: true, maxSockets: 10 }),
  httpsAgent: new https.Agent({ keepAlive: true, maxSockets: 10 }),
  timeout: 30000,
});

module.exports = {
  livekitAxios,
};
