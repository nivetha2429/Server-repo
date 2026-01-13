const mongoose = require('mongoose');

const SystemSettingsSchema = new mongoose.Schema({
    heartbeatInterval: {
        type: Number,
        default: 15,
        min: 1
    },
    allowSimChange: {
        type: Boolean,
        default: false
    },
    allowOfflineUnlock: {
        type: Boolean,
        default: false
    },
    autoLockOnTamper: {
        type: Boolean,
        default: true
    },
    enableGeofencing: {
        type: Boolean,
        default: false
    },
    debugMode: {
        type: Boolean,
        default: false
    },
    lastUpdatedBy: {
        type: mongoose.Schema.Types.ObjectId,
        ref: 'AdminUser'
    }
}, { timestamps: true });

// Ensure only one settings document exists
SystemSettingsSchema.statics.getSettings = async function () {
    let settings = await this.findOne();
    if (!settings) {
        settings = await this.create({});
    }
    return settings;
};

module.exports = mongoose.model('SystemSettings', SystemSettingsSchema);
