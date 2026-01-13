const crypto = require('crypto');
const fs = require('fs');

/**
 * Calculates the SHA-256 checksum of a file.
 * Returns URL-safe Base64 format (Required by standard Android DPC provisioning).
 * 
 * @param {string} filePath - Absolute path to the file
 * @returns {string} - URL-safe Base64 encoded SHA-256 hash
 */
function getApkChecksum(filePath) {
    if (!fs.existsSync(filePath)) {
        throw new Error(`File not found at ${filePath}`);
    }

    const fileBuffer = fs.readFileSync(filePath);
    const hash = crypto.createHash('sha256').update(fileBuffer).digest();

    // URL-safe Base64: replace + with -, / with _, and REMOVE padding =
    return hash.toString('base64')
        .replace(/\+/g, '-')
        .replace(/\//g, '_')
        .replace(/=+$/, '');
}

/**
 * Calculates the SHA-256 checksum of a file in UPPERCASE HEX.
 * Used for Samsung Knox specific pre-flight checks if needed.
 */
function getApkChecksumHex(filePath) {
    if (!fs.existsSync(filePath)) {
        throw new Error(`File not found at ${filePath}`);
    }

    const fileBuffer = fs.readFileSync(filePath);
    return crypto.createHash('sha256').update(fileBuffer).digest('hex').toUpperCase();
}

module.exports = { getApkChecksum, getApkChecksumHex };
