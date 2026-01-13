const express = require('express');
const router = express.Router();
const auth = require('../middleware/auth');
const checkRole = require('../middleware/checkRole');
const Customer = require('../models/Customer');
const AuditLog = require('../models/AuditLog');
const AdminUser = require('../models/AdminUser');
const Device = require('../models/Device');
const fcmService = require('../services/fcmService');
const logger = require('../config/logger');

/**
 * @route   POST /api/maintenance/sync-all
 * @desc    Broadcast SYNC command to all active devices
 * @access  Private (SUPER_ADMIN only)
 */
router.post('/sync-all', auth, checkRole('SUPER_ADMIN'), async (req, res) => {
    try {
        const activeCustomers = await Customer.find({
            'deviceStatus.status': { $ne: 'removed' }
        }).select('fcmToken id');

        let successCount = 0;
        let failCount = 0;

        // Process in batches to avoid overwhelming FCM
        for (const customer of activeCustomers) {
            if (customer.fcmToken) {
                const success = await fcmService.sendRemoteCommand(customer.fcmToken, {
                    command: 'SYNC_DATA',
                    priority: 'high'
                });
                if (success) successCount++;
                else failCount++;
            } else {
                failCount++;
            }
        }

        logger.logSystemEvent('GLOBAL_SYNC_TRIGGERED', {
            triggeredBy: req.user._id,
            totalDevices: activeCustomers.length,
            success: successCount,
            failed: failCount
        });

        res.json({
            success: true,
            message: `Sync command sent to ${successCount} devices. ${failCount} failed/skipped.`,
            stats: { total: activeCustomers.length, success: successCount, failed: failCount }
        });
    } catch (error) {
        logger.error('Global sync error', { error: error.message });
        res.status(500).json({ success: false, message: 'Failed to trigger global sync' });
    }
});

/**
 * @route   GET /api/maintenance/logs/export
 * @desc    Export recent audit logs
 * @access  Private (SUPER_ADMIN only)
 */
router.get('/logs/export', auth, checkRole('SUPER_ADMIN'), async (req, res) => {
    try {
        const logs = await AuditLog.find()
            .sort({ createdAt: -1 })
            .limit(1000)
            .lean();

        res.json({
            success: true,
            count: logs.length,
            logs
        });
    } catch (error) {
        res.status(500).json({ success: false, message: 'Failed to export logs' });
    }
});

/**
 * @route   DELETE /api/maintenance/logs/cleanup
 * @desc    Prune audit logs older than 30 days
 * @access  Private (SUPER_ADMIN only)
 */
router.delete('/logs/cleanup', auth, checkRole('SUPER_ADMIN'), async (req, res) => {
    try {
        const thirtyDaysAgo = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000);
        const result = await AuditLog.deleteMany({ createdAt: { $lt: thirtyDaysAgo } });

        logger.logSystemEvent('LOGS_CLEANUP', {
            triggeredBy: req.user._id,
            deletedCount: result.deletedCount
        });

        res.json({
            success: true,
            message: `Cleanup complete. Deleted ${result.deletedCount} old log entries.`,
            deletedCount: result.deletedCount
        });
    } catch (error) {
        res.status(500).json({ success: false, message: 'Failed to prune logs' });
    }
});

/**
 * @route   POST /api/maintenance/stats/recalculate
 * @desc    Recalculate device counts for all admins
 * @access  Private (SUPER_ADMIN only)
 */
router.post('/stats/recalculate', auth, checkRole('SUPER_ADMIN'), async (req, res) => {
    try {
        const admins = await AdminUser.find({ role: 'ADMIN' });
        const results = [];

        for (const admin of admins) {
            const deviceCount = await Device.countDocuments({
                dealerId: admin._id,
                state: { $ne: 'REMOVED' }
            });
            const customerCount = await Customer.countDocuments({
                dealerId: admin._id,
                'deviceStatus.status': { $ne: 'removed' }
            });

            results.push({
                adminId: admin._id,
                name: admin.name,
                currentLimit: admin.deviceLimit,
                deviceUsage: deviceCount,
                customerCount: customerCount
            });
        }

        res.json({
            success: true,
            message: 'Stats recalculated successfully',
            data: results
        });
    } catch (error) {
        res.status(500).json({ success: false, message: 'Failed to recalculate stats' });
    }
});

module.exports = router;
