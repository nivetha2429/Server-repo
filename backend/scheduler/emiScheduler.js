const Customer = require('../models/Customer');
const Device = require('../models/Device');

/**
 * EMI Scheduler Service
 * Checks continuously for overdue payments and auto-locks devices.
 */
class EmiScheduler {
    constructor() {
        // Run check every 1 hour
        this.CHECK_INTERVAL = 60 * 60 * 1000;
    }

    start() {
        console.log('⏰ EMI Scheduler started (Interval: 1 hour)');
        this.checkOverdueEMIs(); // Run immediately on startup
        this.checkOfflineDuration(); // Run offline check immediately

        setInterval(() => {
            this.checkOverdueEMIs();
            this.checkOfflineDuration();
        }, this.CHECK_INTERVAL);
    }

    /**
     * Checks for devices that have been offline for > 72 hours
     */
    async checkOfflineDuration() {
        try {
            console.log('🔍 Checking for long-offline devices...');
            const AuditLog = require('../models/AuditLog');
            const threeDaysAgo = new Date(Date.now() - 3 * 24 * 60 * 60 * 1000);

            const offlineCustomers = await Customer.find({
                'deviceStatus.lastSeen': { $lt: threeDaysAgo },
                'deviceStatus.status': { $ne: 'removed' } // Ignore removed
            });

            if (offlineCustomers.length === 0) return;

            console.log(`⚠️ Found ${offlineCustomers.length} devices offline > 3 days.`);

            for (const customer of offlineCustomers) {
                // Check if we already alerted today to avoid spam
                const today = new Date();
                today.setHours(0, 0, 0, 0);

                const existingLog = await AuditLog.findOne({
                    action: 'OFFLINE_ALERT',
                    targetId: customer._id.toString(),
                    timestamp: { $gte: today }
                });

                if (!existingLog) {
                    await new AuditLog({
                        action: 'OFFLINE_ALERT',
                        targetName: customer.name,
                        targetId: customer._id.toString(),
                        details: {
                            lastSeen: customer.deviceStatus.lastSeen,
                            daysOffline: Math.floor((Date.now() - new Date(customer.deviceStatus.lastSeen).getTime()) / (1000 * 60 * 60 * 24))
                        }
                    }).save();

                    // Optional: Push to security events on customer model too
                    customer.securityEvents.push({
                        event: 'OFFLINE_WARNING',
                        timestamp: new Date(),
                        details: 'Device offline for > 3 days'
                    });
                    await customer.save();
                }
            }

        } catch (err) {
            console.error('❌ Offline Checker Error:', err);
        }
    }

    async checkOverdueEMIs() {
        try {
            console.log('🔍 Checking for overdue EMIs...');

            const today = new Date();
            today.setHours(0, 0, 0, 0);

            // Find customers with nextPaymentDate in the past AND not already locked
            const overdueCustomers = await Customer.find({
                nextPaymentDate: { $lt: today },
                isLocked: { $ne: true }
            });

            if (overdueCustomers.length === 0) {
                console.log('✅ No new overdue EMIs found.');
                return;
            }

            console.log(`⚠️ Found ${overdueCustomers.length} overdue customers. Locking devices...`);

            for (const customer of overdueCustomers) {
                await this.lockCustomerDevice(customer);
            }

        } catch (err) {
            console.error('❌ EMI Scheduler Error:', err);
        }
    }

    async lockCustomerDevice(customer) {
        try {
            console.log(`🔒 Auto-locking device for ${customer.name} (Overdue since ${customer.nextPaymentDate})`);

            // 1. Update Customer Lock State
            customer.isLocked = true;
            customer.lockMessage = "EMI Payment Overdue. Please pay immediately to unlock.";
            customer.deviceStatus.status = 'locked';
            customer.deviceStatus.errorMessage = "EMI Overdue - Auto Locked";

            customer.lockHistory.push({
                id: Date.now().toString(),
                action: 'locked',
                reason: 'EMI Auto-Lock (Payment Overdue)',
                timestamp: new Date().toISOString()
            });

            await customer.save();

            // 2. Sync to Device Model
            await Device.updateMany(
                { assignedCustomerId: customer.id },
                {
                    $set: {
                        state: 'LOCKED',
                        lockReason: 'EMI Overdue'
                    },
                    $push: {
                        lockHistory: {
                            action: 'LOCKED',
                            reason: 'EMI Auto-Lock',
                            timestamp: new Date()
                        }
                    }
                }
            );

        } catch (err) {
            console.error(`❌ Failed to lock customer ${customer.id}:`, err);
        }
    }
}

module.exports = new EmiScheduler();
