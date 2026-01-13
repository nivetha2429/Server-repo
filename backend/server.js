console.log('🔥 SERVER PROCESS STARTED');
process.on('uncaughtException', (err) => {
    console.error('🔥 CRITICAL STARTUP ERROR:', err);
    process.exit(1);
});

require('dotenv').config({ path: __dirname + '/.env' });
const express = require('express');
const mongoose = require('mongoose');
const cors = require('cors');
const path = require('path');
const logger = require('./config/logger');
const requestLogger = require('./middleware/requestLogger');
const errorHandler = require('./middleware/errorHandler');

const app = express();
const PORT = process.env.PORT || 5000;

// Middleware
app.use(cors({
    origin: ['http://localhost:8080', 'http://localhost:8081', 'http://localhost:5173', 'http://127.0.0.1:8081', 'http://localhost:8082'],
    credentials: true,
    methods: ['GET', 'POST', 'PUT', 'DELETE', 'OPTIONS']
}));
app.use(express.json({ limit: '50mb' }));
app.use(express.urlencoded({ limit: '50mb', extended: true }));
app.use(requestLogger); // Log all requests

// Start EMI Scheduler
try {
    const emiScheduler = require('./scheduler/emiScheduler');
    emiScheduler.start();
    logger.logSystemEvent('EMI Scheduler Started');
} catch (err) {
    logger.error('Failed to start EMI Scheduler', { error: err.message, stack: err.stack });
}

// Initialize Firebase Cloud Messaging
try {
    const fcmService = require('./services/fcmService');
    fcmService.initializeFCM();
} catch (err) {
    logger.error('Failed to initialize FCM', { error: err.message, stack: err.stack });
}

// Define MIME types (handled in setHeaders below)
// express.static.mime.define({ 'application/vnd.android.package-archive': ['apk'] });

// 🔒 CRITICAL: Serve APKs from ROOT /apk directory (NEW STRUCTURE)
app.use('/apk', (req, res, next) => {
    // Only handle direct APK files, not subdirectories
    if (req.url.endsWith('.apk')) {
        logger.info('APK Request (Root)', { file: req.url, ip: req.ip });

        res.on('finish', () => {
            logger.info('APK Response sent', {
                headers: res.getHeaders(),
                statusCode: res.statusCode
            });
        });
    }
    next();
}, express.static(path.join(__dirname, 'public/apk'), {
    setHeaders: (res, filePath) => {
        if (filePath.endsWith('.apk')) {
            res.set('Content-Type', 'application/vnd.android.package-archive');
            res.set('Content-Encoding', 'identity'); // CRITICAL: Disable compression
            res.set('Cache-Control', 'public, max-age=3600');

            const fs = require('fs');
            const stat = fs.statSync(filePath);
            res.set('Content-Length', stat.size);
            logger.info('Serving APK', { size: stat.size, path: filePath });
        }
    }
}));

// 🔒 CRITICAL: Serve Admin APKs with NO compression (for checksum integrity)
app.use('/apk/admin', (req, res, next) => {
    logger.info('Admin APK Request', { file: req.url, ip: req.ip });

    // DEBUG: Log headers before sending
    res.on('finish', () => {
        logger.info('Admin APK Response sent', {
            headers: res.getHeaders(),
            statusCode: res.statusCode
        });
    });

    next();
}, express.static(path.join(__dirname, 'public/apk/admin'), {
    setHeaders: (res, filePath) => {
        if (filePath.endsWith('.apk')) {
            res.set('Content-Type', 'application/vnd.android.package-archive');
            res.set('Content-Encoding', 'identity'); // CRITICAL: Disable compression
            res.set('Cache-Control', 'public, max-age=3600');

            // Explicitly set Content-Length to avoid chunked transfer which might confuse checksum
            const fs = require('fs');
            const stat = fs.statSync(filePath);
            res.set('Content-Length', stat.size);
            logger.info('Serving Admin APK', { size: stat.size, path: filePath });
        }
    }
}));

// 🔒 CRITICAL: Serve User APKs with NO compression
app.use('/apk/user', (req, res, next) => {
    logger.info('User APK Request', { file: req.url, ip: req.ip });
    next();
}, express.static(path.join(__dirname, 'public/apk/user'), {
    setHeaders: (res, filePath) => {
        if (filePath.endsWith('.apk')) {
            res.set('Content-Type', 'application/vnd.android.package-archive');
            // res.set('Content-Disposition', 'attachment');
            res.set('Content-Encoding', 'identity'); // CRITICAL: Disable compression
            res.set('Cache-Control', 'public, max-age=3600');
        }
    }
}));

// 🔒 CRITICAL: Serve Super Admin APKs with NO compression
app.use('/apk/superadmin', (req, res, next) => {
    logger.info('Super Admin APK Request', { file: req.url, ip: req.ip });
    next();
}, express.static(path.join(__dirname, 'public/apk/superadmin'), {
    setHeaders: (res, filePath) => {
        if (filePath.endsWith('.apk')) {
            res.set('Content-Type', 'application/vnd.android.package-archive');
            // res.set('Content-Disposition', 'attachment');
            res.set('Content-Encoding', 'identity'); // CRITICAL: Disable compression
            res.set('Cache-Control', 'public, max-age=3600');
        }
    }
}));

// Note: /downloads route removed as it is legacy. All APKs are now in /apk

// Serve staff files (like admin APKs) from public/staff folder
app.use('/staff', (req, res, next) => {
    logger.info('Staff File Request', { file: req.url, ip: req.ip });
    next();
}, express.static(path.join(__dirname, 'public/staff'), {
    setHeaders: (res, path) => {
        if (path.endsWith('.apk')) {
            res.set('Content-Type', 'application/vnd.android.package-archive');
        }
    }
}));

// DEBUG ROUTE - Remove in production
app.get('/debug-files', (req, res) => {
    try {
        const fs = require('fs');
        const publicPath = path.join(__dirname, 'public');
        if (!fs.existsSync(publicPath)) {
            return res.status(404).json({ error: 'Public folder not found' });
        }
        const files = fs.readdirSync(publicPath);
        const fileStats = files.map(file => {
            const stat = fs.statSync(path.join(publicPath, file));
            return {
                name: file,
                size: stat.size,
                created: stat.birthtime
            };
        });
        res.json({
            path: publicPath,
            files: fileStats,
            dirname: __dirname
        });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// Health Check (Fly.io compatible)
app.get('/api/healthz', (req, res) => res.status(200).json({ status: 'ok' }));

// Health Check (detailed)
app.get('/api/health', async (req, res) => {
    const fs = require('fs');

    // Check storage
    const storagePaths = ['public/apk', 'public/apk/admin', 'public/apk/user'];
    const SYSTEM_VERSION = '3.7.1';
    const storageStatus = {};
    storagePaths.forEach(p => {
        const fullPath = path.join(__dirname, p);
        storageStatus[p] = fs.existsSync(fullPath);
    });

    let dbSize = 0;
    let deviceStats = {
        online: 0,
        offline: 0,
        locked: 0,
        total: 0
    };

    if (mongoose.connection.readyState === 1) {
        try {
            const stats = await mongoose.connection.db.stats();
            dbSize = stats.dataSize || 0;

            // 🔍 LIVE DEVICE MONITORING
            const Customer = require('./models/Customer');
            const fiveMinsAgo = new Date(Date.now() - 5 * 60 * 1000);

            const [total, online, locked] = await Promise.all([
                Customer.countDocuments({}),
                Customer.countDocuments({ 'deviceStatus.lastSeen': { $gt: fiveMinsAgo } }),
                Customer.countDocuments({ isLocked: true })
            ]);

            deviceStats = {
                online,
                offline: total - online,
                locked,
                total
            };

        } catch (e) {
            console.error('Failed to get DB/Device stats:', e);
        }
    }

    res.json({
        status: 'ok',
        timestamp: new Date(),
        version: SYSTEM_VERSION, // Current system version
        uptime: process.uptime(),
        memory: process.memoryUsage(),
        database: {
            status: mongoose.connection.readyState === 1 ? 'connected' : 'disconnected',
            name: mongoose.connection.name,
            size: dbSize
        },
        services: {
            scheduler: 'active', // Placeholder for now
            fcm: 'initialized' // Placeholder for now
        },
        storage: storageStatus,
        deviceStats // 🚀 NEW: Live numbers
    });
});

// Version Info - Dynamic (Reads from version.json)
app.get('/version', (req, res) => {
    try {
        const fs = require('fs');
        const versionPath = path.join(__dirname, 'public/apk/version.json');
        if (fs.existsSync(versionPath)) {
            // Use fs.readFileSync to avoid require() cache
            const versionData = JSON.parse(fs.readFileSync(versionPath, 'utf8'));
            res.json(versionData);
        } else {
            res.json({
                apk: 'securefinance-admin-v2.0.5.apk', // Fallback
                type: 'admin',
                version: '2.0.5'
            });
        }
    } catch (e) {
        res.status(500).json({ error: 'Failed to read version info' });
    }
});

// API Routes
app.use('/api/admin', require('./routes/adminUserRoutes')); // Admin user management
app.use('/api/customers', require('./routes/customerRoutes'));
app.use('/api/devices', require('./routes/deviceRoutes'));
app.use('/api/provisioning', require('./routes/provisioningRoutes'));
app.use('/api/payments', require('./routes/paymentRoutes'));
app.use('/api/maintenance', require('./routes/maintenanceRoutes'));
app.use('/api/settings', require('./routes/settingsRoutes'));
app.use('/api', require('./routes/versionRoutes'));

// Serve frontend build (production)
// Check multiple possible locations for 'dist'
const fs = require('fs');
let distPath = path.join(__dirname, 'dist'); // Docker / Production (copied inside)
if (!fs.existsSync(distPath)) {
    distPath = path.join(__dirname, '../dist'); // Local Development
}
logger.info('Serving frontend from', { path: distPath });

app.use(express.static(distPath));

// SPA fallback - index.html for all other routes
app.get(/^(?!\/(api|assets|apk|staff|healthz|health|version|debug-files|ping)).*$/, (req, res) => {
    res.sendFile(path.join(distPath, 'index.html'));
});

// Global error handler (must be last)
app.use(errorHandler);

// Simple Health Check (No DB)
app.get('/ping', (req, res) => res.send('pong'));

// Start HTTP Server FIRST (Fly.io health checks need this)
// Listen explicitly on IPv4 0.0.0.0 to ensure Fly Proxy can reach it
app.listen(PORT, '0.0.0.0', () => {
    logger.logSystemEvent('Server Started', { port: PORT, env: process.env.NODE_ENV || 'development' });
    console.log(`🚀 Server listening on 0.0.0.0:${PORT}`);
});

// MongoDB Connection (non-blocking - server starts even if DB is down)
mongoose.connect(process.env.MONGODB_URI)
    .then(() => {
        logger.logSystemEvent('MongoDB Connected', { uri: process.env.MONGODB_URI?.split('@')[1] });
        console.log('✅ MongoDB connected');
    })
    .catch(err => {
        logger.error('MongoDB Connection Failed', { error: err.message, stack: err.stack });
        console.error('⚠️ MongoDB failed:', err.message);
        // Don't exit - let server continue running for health checks
    });

// Re-connection event listeners
mongoose.connection.on('disconnected', () => {
    logger.warn('MongoDB Disconnected', { message: 'Attempting to reconnect...' });
});

mongoose.connection.on('error', (err) => {
    logger.error('MongoDB Error', { error: err.message });
});

// Process Error Handlers to prevent silent crashes
process.on('unhandledRejection', (reason, promise) => {
    logger.error('Unhandled Promise Rejection', { reason, promise: promise.toString() });
});

process.on('uncaughtException', (err) => {
    logger.error('Uncaught Exception', { error: err.message, stack: err.stack });
    process.exit(1); // Exit after logging
});
