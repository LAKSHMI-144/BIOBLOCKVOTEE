require('dotenv').config({ path: require('path').join(__dirname, '../.env') });
const axios = require('axios');

// Client for the Python AI service. Non-2xx responses are passed through
// (validateStatus) so the Node routes can forward Python's error message/code.
const ai = axios.create({
    baseURL: process.env.PYTHON_AI_URL || 'http://127.0.0.1:5001',
    timeout: 60000,
    headers: { 'X-Internal-Key': process.env.INTERNAL_API_KEY || '' },
    validateStatus: () => true
});

module.exports = ai;
