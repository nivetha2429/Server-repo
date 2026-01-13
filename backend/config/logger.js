const winston = require('winston');
const DailyRotateFile = require('winston-daily-rotate-file');
const path = require('path');

// Define log format
const logFormat = winston.format.combine(
    winston.format.timestamp({ format: 'YYYY-MM-DD HH:mm:ss' }),
    winston.format.errors({ stack: true }),
    winston.format.splat(),
    winston.format.json()
);

// Console format for development
const consoleFormat = winston.format.combine(
    winston.format.colorize(),
    winston.format.timestamp({ format: 'HH:mm:ss' }),
    winston.format.printf(({ timestamp, level, message, ...meta }) => {
        let msg = `${timestamp} [${level}]: ${message}`;
        if (Object.keys(meta).length > 0) {
            msg += ` ${JSON.stringify(meta)}`;
        }
        return msg;
    })
);

// Configure transports
const transports = [
    new winston.transports.Console({
        format: consoleFormat,
        level: process.env.LOG_LEVEL || 'info'
    })
];

// File logging disabled for stability in Fly.io
// Only using Console transport which Fly.io captures automatically

// Create logger instance
const logger = winston.createLogger({
    level: process.env.LOG_LEVEL || 'info',
    format: logFormat,
    transports,
    exitOnError: false
});

// Helper methods for structured logging
logger.logRequest = (req, statusCode, duration) => {
    logger.info('HTTP Request', {
        method: req.method,
        url: req.originalUrl,
        statusCode,
        duration: `${duration}ms`,
        ip: req.ip,
        userAgent: req.get('user-agent')
    });
};

logger.logDeviceEvent = (event, deviceId, customerId, details = {}) => {
    logger.warn('Device Event', {
        event,
        deviceId,
        customerId,
        ...details
    });
};

logger.logSecurityEvent = (event, details = {}) => {
    logger.error('Security Event', {
        event,
        timestamp: new Date().toISOString(),
        ...details
    });
};

logger.logSystemEvent = (event, details = {}) => {
    logger.info('System Event', {
        event,
        ...details
    });
};

module.exports = logger;
