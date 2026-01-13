const mongoose = require('mongoose');

const AuditLogSchema = new mongoose.Schema({
    action: {
        type: String,
        required: true,
        enum: [
            // Admin Actions
            'ADMIN_LOGIN',
            'ADMIN_CREATED',
            'ADMIN_UPDATED',
            'ADMIN_DEACTIVATED',
            'DEVICE_LIMIT_UPDATED',
            'CUSTOMER_CREATED',
            'CUSTOMER_UPDATED',
            'CUSTOMER_REMOVED',

            // Device Actions
            'DEVICE_LOCKED',
            'DEVICE_UNLOCKED',
            'DEVICE_WIPED',
            'POLICY_UPDATED',

            // Security Events (Device Reported)
            'SIM_TAMPERED',
            'UNLOCK_FAILED',
            'SAFE_MODE_ATTEMPT',
            'OFFLINE_ALERT',
            'ROOT_DETECTED'
        ]
    },
    actorId: {
        type: mongoose.Schema.Types.ObjectId,
        ref: 'AdminUser',
        required: false // May be system or null for device events
    },
    actorName: { type: String }, // Snapshot for display
    targetId: {
        type: String, // Can be customerId or adminId
        required: false
    },
    targetName: { type: String }, // Snapshot
    ipAddress: { type: String },
    details: { type: mongoose.Schema.Types.Mixed }, // Flexible payload
    timestamp: { type: Date, default: Date.now }
});

// Static helper to create logs easily
AuditLogSchema.statics.log = async function (data) {
    try {
        const log = new this(data);
        await log.save();
        return log;
    } catch (err) {
        console.error('Failed to create audit log:', err);
        // Don't throw, just log error so main flow isn't interrupted
        return null;
    }
};

// View helper
AuditLogSchema.methods.toDisplay = function () {
    return {
        id: this._id,
        action: this.action,
        actor: this.actorName || 'System',
        target: this.targetName || 'N/A',
        time: this.timestamp,
        details: this.details
    };
};

module.exports = mongoose.model('AuditLog', AuditLogSchema);
