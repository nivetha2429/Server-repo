const express = require('express');
const router = express.Router();
const auth = require('../middleware/auth');
const checkRole = require('../middleware/checkRole');
const SystemSettings = require('../models/SystemSettings');
const logger = require('../config/logger');

/**
 * @route   GET /api/settings/advanced
 * @desc    Get global advanced settings
 * @access  Private (SUPER_ADMIN and ADMIN can view, though UI only shows for high level)
 */
router.get('/advanced', auth, async (req, res) => {
    try {
        const settings = await SystemSettings.getSettings();
        res.json(settings);
    } catch (error) {
        logger.error('Error fetching advanced settings', { error: error.message });
        res.status(500).json({ success: false, message: 'Failed to fetch settings' });
    }
});

/**
 * @route   POST /api/settings/advanced
 * @desc    Update global advanced settings
 * @access  Private (SUPER_ADMIN only)
 */
router.post('/advanced', auth, checkRole('SUPER_ADMIN'), async (req, res) => {
    try {
        const {
            heartbeatInterval,
            allowSimChange,
            allowOfflineUnlock,
            autoLockOnTamper,
            enableGeofencing,
            debugMode
        } = req.body;

        const settings = await SystemSettings.getSettings();

        settings.heartbeatInterval = heartbeatInterval !== undefined ? heartbeatInterval : settings.heartbeatInterval;
        settings.allowSimChange = allowSimChange !== undefined ? allowSimChange : settings.allowSimChange;
        settings.allowOfflineUnlock = allowOfflineUnlock !== undefined ? allowOfflineUnlock : settings.allowOfflineUnlock;
        settings.autoLockOnTamper = autoLockOnTamper !== undefined ? autoLockOnTamper : settings.autoLockOnTamper;
        settings.enableGeofencing = enableGeofencing !== undefined ? enableGeofencing : settings.enableGeofencing;
        settings.debugMode = debugMode !== undefined ? debugMode : settings.debugMode;
        settings.lastUpdatedBy = req.user._id;

        await settings.save();

        logger.logSystemEvent('ADVANCED_SETTINGS_UPDATED', {
            updatedBy: req.user._id,
            changes: req.body
        });

        res.json({
            success: true,
            message: 'Advanced settings updated successfully',
            settings
        });
    } catch (error) {
        logger.error('Error updating advanced settings', { error: error.message });
        res.status(500).json({ success: false, message: 'Failed to update settings' });
    }
});

module.exports = router;
