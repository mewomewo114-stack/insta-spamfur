const express = require('express');
const { Client } = require('instagrapi');
const http = require('http');
const { WebSocketServer } = require('ws');
const path = require('path');
const fs = require('fs');

const app = express();
const server = http.createServer(app);
const wss = new WebSocketServer({ server });

app.use(express.static(path.join(__dirname, 'public')));
app.use(express.json());

// State Management
let client = null;
let isLoggedIn = false;
let otpRequested = false;
let pendingOtpCallback = null;
let spamConfig = {
    target: '', // GC ID or Username
    message: '',
    delaySeconds: 5,
    isSpamming: false,
    intervalId: null
};

// Helper: Send Log to Web Panel
function broadcastLog(message, type = 'info') {
    const logData = JSON.stringify({ msg: message, type, time: new Date().toISOString() });
    wss.clients.forEach(client => {
        if (client.readyState === 1) { // OPEN
            client.send(logData);
        }
    });
}

// Helper: Request OTP from Instagrapi
async function requestOtp(client) {
    return new Promise((resolve) => {
        pendingOtpCallback = resolve;
        otpRequested = true;
        broadcastLog('🔐 Instagram sent an OTP. Please enter it below.', 'warning');
    });
}

// Instagrapi Event Listeners
const igClient = new Client();

igClient.on('login', () => {
    isLoggedIn = true;
    otpRequested = false;
    broadcastLog('✅ Successfully Logged In!', 'success');
});

igClient.on('challenge', async (challenge) => {
    broadcastLog('⚠️ Challenge Detected. Waiting for OTP...', 'warning');
    try {
        await challenge.resolve(); // This triggers the SMS/Email OTP
        const otpCode = await requestOtp(igClient);
        await challenge.verify(otpCode);
        broadcastLog(`✅ OTP Verified: ${otpCode}`, 'success');
    } catch (e) {
        broadcastLog(`❌ OTP Error: ${e.message}`, 'error');
    }
});

igClient.on('log', (log) => {
    // Filter out noise, only show important logs
    if (log.level === 'info' && !log.msg.includes('GET')) {
        broadcastLog(log.msg, 'info');
    } else if (log.level === 'warn') {
        broadcastLog(log.msg, 'warning');
    } else if (log.level === 'error') {
        broadcastLog(log.msg, 'error');
    }
});

igClient.on('error', (err) => {
    broadcastLog(`❌ Error: ${err.message}`, 'error');
});

// ================= API ROUTES =================

// 1. Login
app.post('/api/login', async (req, res) => {
    const { username, password } = req.body;
    
    if (!username || !password) {
        return res.status(400).json({ error: 'Username and Password required' });
    }

    try {
        broadcastLog(`🔄 Logging in as ${username}...`, 'info');
        
        // Set up OTP listener before logging in
        igClient.on('login', () => {
            isLoggedIn = true;
            broadcastLog('✅ Login Successful!', 'success');
        });

        igClient.on('challenge', async (challenge) => {
            broadcastLog('⚠️ OTP Required. Enter it in the panel.', 'warning');
            try {
                await challenge.resolve();
                const otp = await requestOtp(igClient);
                await challenge.verify(otp);
                broadcastLog(`✅ OTP Accepted: ${otp}`, 'success');
            } catch (e) {
                broadcastLog(`❌ OTP Failed: ${e.message}`, 'error');
            }
        });

        await igClient.login(username, password);
        client = igClient;
        res.json({ success: true });
    } catch (error) {
        broadcastLog(`❌ Login Failed: ${error.message}`, 'error');
        res.status(500).json({ error: error.message });
    }
});

// 2. Submit OTP
app.post('/api/otp', async (req, res) => {
    const { code } = req.body;
    if (pendingOtpCallback) {
        pendingOtpCallback(code);
        pendingOtpCallback = null;
        res.json({ success: true });
    } else {
        res.status(400).json({ error: 'No OTP requested currently' });
    }
});

// 3. Start Spam
app.post('/api/spam/start', (req, res) => {
    const { target, message, delaySeconds } = req.body;
    
    if (!target || !message || !delaySeconds) {
        return res.status(400).json({ error: 'All fields required' });
    }

    spamConfig.target = target;
    spamConfig.message = message;
    spamConfig.delaySeconds = parseInt(delaySeconds);
    spamConfig.isSpamming = true;

    broadcastLog(`🚀 Spam Started! Target: ${target}, Delay: ${delaySeconds}s`, 'success');
    
    // Start Loop
    if (spamConfig.intervalId) clearInterval(spamConfig.intervalId);
    
    spamConfig.intervalId = setInterval(async () => {
        if (!isLoggedIn || !client) {
            broadcastLog('⏸️ Paused: Not logged in', 'warning');
            return;
        }

        try {
            let threadId = null;
            
            // Determine if target is a GC ID or Username
            if (spamConfig.target.includes('#')) {
                // It's a Group Chat ID
                threadId = spamConfig.target;
            } else {
                // It's a Username - find user ID first
                try {
                    const user = await client.userInfoByUsername(spamConfig.target);
                    // Create or get direct thread
                    const threads = await client.directThreadsByParticipants([user.pk]);
                    if (threads.length > 0) {
                        threadId = threads[0].thread_id;
                    } else {
                        // Create new thread
                        const thread = await client.directThread([user.pk]);
                        threadId = thread.thread_id;
                    }
                } catch (e) {
                    broadcastLog(`❌ Could not find user: ${spamConfig.target}`, 'error');
                    return;
                }
            }

            if (!threadId) {
                broadcastLog('❌ Thread ID missing', 'error');
                return;
            }

            await client.directSend(threadId, spamConfig.message);
            broadcastLog(`✅ Sent: "${spamConfig.message}" to ${spamConfig.target}`, 'success');

        } catch (error) {
            broadcastLog(`❌ Send Error: ${error.message}`, 'error');
            // Reset spam on error to avoid infinite loops of errors
            spamConfig.isSpamming = false;
            clearInterval(spamConfig.intervalId);
            broadcastLog('⏹️ Spam stopped due to error.', 'warning');
        }
    }, spamConfig.delaySeconds * 1000);

    res.json({ success: true });
});

// 4. Stop Spam
app.post('/api/spam/stop', (req, res) => {
    spamConfig.isSpamming = false;
    if (spamConfig.intervalId) {
        clearInterval(spamConfig.intervalId);
        spamConfig.intervalId = null;
    }
    broadcastLog('⏹️ Spam Stopped.', 'warning');
    res.json({ success: true });
});

// ================= KEEP ALIVE FOR RENDER =================
app.get('/', (req, res) => {
    res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

// Start Server
const PORT = process.env.PORT || 3000;
server.listen(PORT, () => {
    console.log(`🚀 Server running on port ${PORT}`);
    broadcastLog('🚀 Panel is ready. Connect via web.', 'success');
});
