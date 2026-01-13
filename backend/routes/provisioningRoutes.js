const express = require('express');
const router = express.Router();
const path = require('path');
const fs = require('fs');
const { getApkChecksum } = require('../utils/checksum');

// GET /api/provisioning/payload/:customerId
router.get('/payload/:customerId', (req, res) => {
    try {
        const { customerId } = req.params;
        const { wifiSsid, wifiPassword } = req.query; // Accept Wi-Fi credentials for Samsung Knox

        // Detect Final Base URL (Prioritize Env Var, fallback to production)
        const baseUrl = process.env.PROVISIONING_BASE_URL || 'http://localhost:5000';

        console.log(`[PROVISIONING] Serving payload for ${customerId} | Base URL: ${baseUrl}`);


        // 🎯 ADMIN APK Version Sync
        let apkVersion = '3.10.13'; // Updated fallback to match current version
        try {
            const versionFile = path.join(__dirname, '../public/apk/version.json');
            if (fs.existsSync(versionFile)) {
                const versionData = JSON.parse(fs.readFileSync(versionFile, 'utf8'));
                if (versionData.admin && versionData.admin.version) {
                    // Remove 'v' prefix if present
                    apkVersion = versionData.admin.version.replace(/^v/, '');
                }
            }
        } catch (e) {
            console.error("Failed to read version from version.json", e);
        }

        const apkFileName = `admin-dpc-v${apkVersion}.apk`;
        const downloadUrl = `${baseUrl}/apk/${apkFileName}`;

        const apkPath = path.join(__dirname, '../public/apk', apkFileName);

        // 🔒 CRITICAL: Use CERTIFICATE SHA-256 fingerprint (URL-safe Base64 format)
        // This is the signing certificate fingerprint, NOT the APK file checksum
        // Android Enterprise provisioning often requires the signature hash for DPC verification.
        const checksum = 'e9ygQ56DS5kfesc05x2VUg6JifBkE9w8-5PBqrBnEm4';

        // Verify APK exists (for logging)
        if (fs.existsSync(apkPath)) {
            const stats = fs.statSync(apkPath);
            console.log(`✅ APK found: ${apkFileName} | Size: ${stats.size} bytes`);
        } else {
            console.warn(`⚠️ APK missing at ${apkPath}`);
        }

        console.log(`📦 APK Download URL: ${downloadUrl}`);

        // 🔒 DYNAMIC PACKAGE CHECKSUM: Calculate SHA-256 of the actual APK file
        let packageChecksum = null;
        try {
            // 🔄 DYNAMIC: Calculate from file on disk (Since we committed the exact APK to repo)
            if (fs.existsSync(apkPath)) {
                packageChecksum = getApkChecksum(apkPath);
                console.log(`✅ Calculated Package Checksum: ${packageChecksum}`);
            }
        } catch (e) {
            console.error("Failed to calculate package checksum", e);
        }

        // Construct Android Enterprise Provisioning Payload (ANDROID 10-15 COMPATIBLE)
        const payload = {
            "android.app.extra.PROVISIONING_DEVICE_ADMIN_COMPONENT_NAME":
                "com.securefinance.emilock.admin/com.securefinance.emilock.admin.AdminReceiver",

            "android.app.extra.PROVISIONING_DEVICE_ADMIN_PACKAGE_NAME":
                "com.securefinance.emilock.admin",

            "android.app.extra.PROVISIONING_DEVICE_ADMIN_PACKAGE_DOWNLOAD_LOCATION":
                downloadUrl,

            "android.app.extra.PROVISIONING_DEVICE_ADMIN_PACKAGE_CHECKSUM":
                packageChecksum,

            "android.app.extra.PROVISIONING_DEVICE_ADMIN_SIGNATURE_CHECKSUM":
                checksum,

            "android.app.extra.PROVISIONING_SKIP_ENCRYPTION": true,
            "android.app.extra.PROVISIONING_LEAVE_ALL_SYSTEM_APPS_ENABLED": true,
            "android.app.extra.PROVISIONING_SKIP_EDUCATION_SCREENS": true,
            "android.app.extra.PROVISIONING_USE_MOBILE_DATA": false,
            "android.app.extra.PROVISIONING_LOCALE": "en_IN",
            "android.app.extra.PROVISIONING_TIME_ZONE": "Asia/Kolkata",
            "android.app.extra.PROVISIONING_KEEP_SCREEN_ON": true,

            // Wi-Fi credentials (Required for Samsung and recommended for all devices)
            ...(wifiSsid && {
                "android.app.extra.PROVISIONING_WIFI_SSID": wifiSsid,
                ...(wifiPassword ? {
                    "android.app.extra.PROVISIONING_WIFI_PASSWORD": wifiPassword,
                    "android.app.extra.PROVISIONING_WIFI_SECURITY_TYPE": "WPA"
                } : {
                    "android.app.extra.PROVISIONING_WIFI_SECURITY_TYPE": "NONE"
                })
            }),

            // Admin extras bundle - passed to DPC after provisioning
            "android.app.extra.PROVISIONING_ADMIN_EXTRAS_BUNDLE": {
                "customerId": customerId,
                "serverUrl": baseUrl
            }
        };

        console.log(`✅ Provisioning payload generated for ${customerId}`);
        console.log(`📦 APK: ${apkFileName}`);
        console.log(`🔐 Package Checksum: ${packageChecksum}`);
        console.log(`🔐 Signature Checksum: ${checksum}`);

        res.json(payload);

    } catch (err) {
        console.error("❌ Provisioning Error:", err);

        res.status(500).json({
            error: "Failed to generate provisioning payload",
            details: err.message,
            hint: "Checksum calculation failed."
        });
    }
});

module.exports = router;

// POST /api/provisioning/status/:customerId - Update provisioning progress
router.post('/status/:customerId', async (req, res) => {
    try {
        const { customerId } = req.params;
        const { stage, status, message } = req.body;

        const Customer = require('../models/Customer');
        const customer = await Customer.findOne({ customerId });

        if (!customer) {
            return res.status(404).json({ error: 'Customer not found' });
        }

        // Add new provisioning stage
        customer.provisioningStages = customer.provisioningStages || [];
        customer.provisioningStages.push({
            stage,
            status,
            message: message || '',
            timestamp: new Date()
        });

        // Update device status based on stage
        if (stage === 'DPC_INSTALLED') {
            customer.deviceStatus.status = 'ADMIN_INSTALLED';
        } else if (stage === 'PROVISIONING_COMPLETE') {
            customer.deviceStatus.status = 'connected';
        }

        await customer.save();

        console.log(`✅ Provisioning status updated: ${customerId} - ${stage} (${status})`);
        res.json({ success: true, stage, status });

    } catch (err) {
        console.error('❌ Provisioning status update error:', err);
        res.status(500).json({ error: 'Failed to update provisioning status' });
    }
});
