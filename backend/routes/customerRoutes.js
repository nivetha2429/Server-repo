const express = require('express');
const router = express.Router();
const Customer = require('../models/Customer');
const Device = require('../models/Device');
const AuditLog = require('../models/AuditLog');
const logger = require('../config/logger');
const auth = require('../middleware/auth');
const checkDeviceLimit = require('../middleware/checkDeviceLimit');

// Get all customers (filtered by dealer)
router.get('/', auth, async (req, res) => {
    try {
        // Build filter based on role
        const filter = req.user.role === 'SUPER_ADMIN'
            ? {}
            : { dealerId: req.user._id };

        // Return newest customers first
        const customers = await Customer.find(filter)
            .populate('dealerId', 'name email')
            .sort({ createdAt: -1 })
            .lean();
        res.json(customers);
    } catch (err) {
        logger.error('Error fetching customers', { error: err.message });
        res.status(500).json({ message: err.message });
    }
});

// Delete all customers (Reset Data) - DANGER ZONE
router.delete('/danger/delete-all', auth, async (req, res) => {
    try {
        if (req.user.role !== 'SUPER_ADMIN') {
            return res.status(403).json({ message: 'Unauthorized action' });
        }

        await Customer.deleteMany({});
        await Device.deleteMany({});
        await AuditLog.deleteMany({});

        res.json({ message: 'All customer, device, and audit data cleared successfully' });
    } catch (err) {
        res.status(500).json({ message: err.message });
    }
});

// Get Next Auto-Increment Loan ID
router.get('/next-loan-id', auth, async (req, res) => {
    try {
        const adminName = req.user.shopName || req.user.name || 'Admin';

        // Derive prefix from Admin's Shop Name or Name (initials, e.g., "Kandhan Mobiles" -> "KM")
        let prefix = adminName
            .split(' ')
            .filter(word => word.length > 0)
            .map(word => word[0].toUpperCase())
            .join('')
            .slice(0, 3); // Max 3 chars

        if (!prefix) prefix = 'SP'; // Fallback

        // Count ONLY this dealer's active/pending customers for their own sequence
        const count = await Customer.countDocuments({
            dealerId: req.user._id,
            'deviceStatus.status': { $ne: 'removed' } // Exclude removed
        });

        const sequence = (count + 1).toString().padStart(3, '0');
        const nextLoanId = `${prefix}-${sequence}`;

        res.json({ nextLoanId, prefix });
    } catch (err) {
        res.status(500).json({ message: err.message });
    }
});

// Get single customer status (Public for Device Heartbeat)
router.get('/:id', async (req, res) => {
    try {
        const customer = await Customer.findOne({ id: req.params.id });
        if (!customer) return res.status(404).json({ message: 'Customer not found' });

        res.json({
            id: customer.id,
            name: customer.name,
            phoneNo: customer.phoneNo, // ✅ Fixed (was customer.mobile)
            address: customer.address,
            // city: customer.city, // Not in schema
            // state: customer.state, // Not in schema
            imei1: customer.imei1,
            imei2: customer.imei2,
            expectedIMEI: customer.expectedIMEI, // ✅ Added
            brand: customer.brand, // ✅ Added
            modelName: customer.modelName, // ✅ Added

            isLocked: customer.isLocked,
            offlineLockToken: customer.offlineLockToken,
            lockMessage: customer.lockMessage,
            supportPhone: customer.supportPhone,

            deviceStatus: customer.deviceStatus,
            deviceFeatures: customer.deviceFeatures,
            policy: customer.policy,
            location: customer.location,

            // 💰 Financial Details
            emiSchedule: customer.emiSchedule,
            paymentHistory: customer.paymentHistory,
            interestRate: customer.interestRate,
            loanId: customer.loanId,
            downPayment: customer.downPayment,
            totalAmount: customer.totalAmount,
            totalEmis: customer.totalEmis,
            emiAmount: customer.emiAmount, // ✅ Ensure this is here

            aadharNo: customer.aadharNo,
            photoUrl: customer.photoUrl,
            simDetails: customer.simDetails,
            lockTitle: customer.lockTitle,
        });
    } catch (err) {
        res.status(500).json({ message: err.message });
    }
});



// Create a new customer with duplicate check
router.post('/', auth, checkDeviceLimit, async (req, res) => {
    try {
        const customerData = req.body;

        // 🔍 DUPLICATE CHECK: Verify imei1 isn't already used
        const existingDevice = await Customer.findOne({ imei1: customerData.imei1 });
        if (existingDevice) {
            return res.status(400).json({
                success: false,
                message: 'Device already registered (Duplicate IMEI detected)'
            });
        }

        // Auto-assign dealerId from authenticated user
        customerData.dealerId = req.user._id;

        // 🆔 Auto-Generate Loan ID if missing (Fallback)
        if (!customerData.loanId) {
            const count = await Customer.countDocuments({});
            customerData.loanId = `SP-${(count + 1).toString().padStart(3, '0')}`;
        }

        // 📅 Auto-Generate EMI Schedule
        // 📅 Auto-Generate EMI Schedule
        if (customerData.totalEmis && customerData.emiAmount) {
            const schedule = [];

            // Priority: Explicit First EMI Date > emiDate (day of month) > Today + 1 Month
            let currentDate;
            let emiDateDay;

            if (customerData.firstEmiDate) {
                currentDate = new Date(customerData.firstEmiDate);
                emiDateDay = currentDate.getDate();
            } else {
                emiDateDay = parseInt(customerData.emiDate) || new Date().getDate();
                currentDate = new Date();
                if (currentDate.getDate() > emiDateDay) {
                    currentDate.setMonth(currentDate.getMonth() + 1);
                }
            }
            // Base starting month/year
            const startMonth = currentDate.getMonth();
            const startYear = currentDate.getFullYear();

            for (let i = 0; i < parseInt(customerData.totalEmis); i++) {
                // Calculate target month and year safely
                const targetDate = new Date(startYear, startMonth + i, 1);

                // Find last day of target month to prevent overflow
                const lastDayOfTargetMonth = new Date(targetDate.getFullYear(), targetDate.getMonth() + 1, 0).getDate();

                // Clamp EMI day to the month's last day
                targetDate.setDate(Math.min(emiDateDay, lastDayOfTargetMonth));

                schedule.push({
                    dueDate: targetDate,
                    amount: customerData.emiAmount,
                    status: 'PENDING'
                });
            }
            customerData.emiSchedule = schedule;
        }

        // Check if IMEI already exists - UPDATE instead of rejecting
        const existing = await Customer.findOne({ imei1: customerData.imei1 });
        if (existing) {
            // Update existing customer
            const updatedCustomer = await Customer.findOneAndUpdate(
                { imei1: customerData.imei1 },
                { $set: customerData },
                { new: true }
            );
            logger.info('Customer updated', { customerId: updatedCustomer.id, name: updatedCustomer.name });
            return res.status(200).json(updatedCustomer);
        }

        const customer = new Customer(customerData);
        const newCustomer = await customer.save();

        logger.logSystemEvent('CUSTOMER_CREATED', {
            customerId: newCustomer.id,
            dealerId: req.user._id,
            createdBy: req.user._id,
            deviceStats: req.deviceStats
        });

        // Create Audit Log
        if (req.user) {
            await AuditLog.log({
                actorId: req.user._id,
                actorRole: req.user.role,
                actorName: req.user.name,
                actorEmail: req.user.email,
                action: existing ? 'UPDATE_CUSTOMER' : 'CREATE_CUSTOMER',
                targetType: 'CUSTOMER',
                targetId: existing ? existing.id : (customer.id || 'NEW'),
                targetName: customerData.name,
                details: customerData,
                ipAddress: req.ip,
                userAgent: req.get('user-agent')
            });
        }

        res.status(201).json(newCustomer);
    } catch (err) {
        if (err.code === 11000) {
            res.status(409).json({ message: 'Duplicate data: a device with this IMEI or ID already exists.' });
        } else {
            res.status(400).json({ message: err.message });
        }
    }
});

// Update a customer
router.patch('/:id', auth, async (req, res) => {
    try {
        // Build filter with ownership check
        const filter = { id: req.params.id };
        if (req.user.role !== 'SUPER_ADMIN') {
            filter.dealerId = req.user._id;
        }

        const customer = await Customer.findOneAndUpdate(filter, req.body, { new: true });
        if (!customer) return res.status(404).json({ message: 'Customer not found or access denied' });

        // Create Audit Log
        if (req.user) {
            await AuditLog.log({
                actorId: req.user._id,
                actorRole: req.user.role,
                actorName: req.user.name,
                actorEmail: req.user.email,
                action: 'UPDATE_CUSTOMER',
                targetType: 'CUSTOMER',
                targetId: customer.id,
                targetName: customer.name,
                details: req.body,
                ipAddress: req.ip,
                userAgent: req.get('user-agent')
            });
        }

        res.json(customer);
    } catch (err) {
        res.status(400).json({ message: err.message });
    }
});

// Delete a customer
router.delete('/:id', auth, async (req, res) => {
    try {
        // Build filter with ownership check
        const filter = { id: req.params.id };
        if (req.user.role !== 'SUPER_ADMIN') {
            filter.dealerId = req.user._id;
        }

        const customer = await Customer.findOneAndDelete(filter);
        if (!customer) return res.status(404).json({ message: 'Customer not found or access denied' });

        // Cascade delete associated devices and logs
        await Device.deleteMany({ assignedCustomerId: req.params.id });
        await AuditLog.deleteMany({ targetId: req.params.id });

        logger.logSystemEvent('CUSTOMER_DELETED', {
            customerId: req.params.id,
            deletedBy: req.user._id
        });

        res.json({ message: 'Customer, devices, and audit logs deleted' });
    } catch (err) {
        res.status(500).json({ message: err.message });
    }
});

// Reconnect a device (Undo soft-removal)
router.post('/:id/reconnect', auth, async (req, res) => {
    try {
        const filter = { id: req.params.id };
        if (req.user.role !== 'SUPER_ADMIN') {
            filter.dealerId = req.user._id;
        }

        const updateData = {
            'deviceStatus.status': 'pending',
            'deviceStatus.errorMessage': null,
            'deviceStatus.installProgress': 0,
            'deviceStatus.steps': {
                qrScanned: false,
                appInstalled: false,
                appLaunched: false,
                permissionsGranted: false,
                detailsFetched: false,
                imeiVerified: false,
                deviceBound: false
            },
            isEnrolled: false,
            isLocked: false
        };

        const customer = await Customer.findOneAndUpdate(
            filter,
            {
                $set: updateData,
                $push: {
                    lockHistory: {
                        id: Date.now().toString(),
                        action: 'reconnected',
                        reason: 'Admin requested reconnection for released device',
                        timestamp: new Date().toISOString()
                    }
                }
            },
            { new: true }
        );

        if (!customer) return res.status(404).json({ message: 'Customer not found or access denied' });

        // Create Audit Log
        if (req.user) {
            await AuditLog.log({
                actorId: req.user._id,
                actorRole: req.user.role,
                actorName: req.user.name,
                actorEmail: req.user.email,
                action: 'UPDATE_CUSTOMER',
                targetType: 'CUSTOMER',
                targetId: customer.id,
                targetName: customer.name,
                details: {
                    reason: 'Device reconnected by admin',
                    previousStatus: 'removed'
                },
                ipAddress: req.ip,
                userAgent: req.get('user-agent')
            });
        }

        res.json(customer);
    } catch (err) {
        res.status(500).json({ message: err.message });
    }
});

// Bulk update customers (optional, useful for resetting mock data to DB)
router.post('/bulk', async (req, res) => {
    try {
        await Customer.deleteMany({});
        const customers = await Customer.insertMany(req.body);
        res.status(201).json(customers);
    } catch (err) {
        res.status(400).json({ message: err.message });
    }
});

// Update device status (called by mobile device during provisioning)
// Update device status (called by mobile device during provisioning)
router.post('/:id/status', async (req, res) => {
    try {
        const { status, installProgress, errorMessage, step, actualBrand, model, androidVersion, androidId } = req.body;

        const updateData = {
            'deviceStatus.status': status || 'installing',
            'deviceStatus.lastStatusUpdate': new Date(),
            'deviceStatus.lastSeen': new Date()
        };

        if (actualBrand) {
            updateData['deviceStatus.technical.brand'] = actualBrand;
            updateData.brand = actualBrand;
        }
        if (model) {
            updateData['deviceStatus.technical.model'] = model;
            updateData.modelName = model;
        }
        if (androidVersion) updateData['deviceStatus.technical.osVersion'] = androidVersion;
        if (androidId) updateData['deviceStatus.technical.androidId'] = androidId;

        if (installProgress !== undefined) {
            updateData['deviceStatus.installProgress'] = installProgress;
        }

        if (errorMessage) {
            updateData['deviceStatus.errorMessage'] = errorMessage;
        }

        // Handle specific onboarding step updates
        if (step || status === 'ADMIN_INSTALLED') {
            const steps = updateData['deviceStatus.steps'] || {};

            if (step === 'qr_scanned' || status === 'ADMIN_INSTALLED') updateData['deviceStatus.steps.qrScanned'] = true;
            if (step === 'installed' || status === 'ADMIN_INSTALLED') updateData['deviceStatus.steps.appInstalled'] = true;
            if (step === 'launched' || status === 'ADMIN_INSTALLED') updateData['deviceStatus.steps.appLaunched'] = true;
            if (step === 'permissions' || status === 'ADMIN_INSTALLED') updateData['deviceStatus.steps.permissionsGranted'] = true;
            if (step === 'details' || status === 'ADMIN_INSTALLED') updateData['deviceStatus.steps.detailsFetched'] = true;
            if (step === 'deviceBound' || status === 'ADMIN_INSTALLED') {
                updateData['deviceStatus.steps.qrScanned'] = true;
                updateData['deviceStatus.steps.appInstalled'] = true;
                updateData['deviceStatus.steps.appLaunched'] = true;
                updateData['deviceStatus.steps.permissionsGranted'] = true;
                updateData['deviceStatus.steps.detailsFetched'] = true;
                updateData['deviceStatus.steps.imeiVerified'] = true;
                updateData['deviceStatus.steps.deviceBound'] = true;
            }
        }

        const customer = await Customer.findOneAndUpdate(
            { id: req.params.id },
            updateData,
            { new: true }
        );

        if (!customer) return res.status(404).json({ message: 'Customer not found' });
        res.json(customer);
    } catch (err) {
        res.status(500).json({ message: err.message });
    }
});

// Verify device details (IMEI, SIM) and sync offline tokens
router.post('/:id/verify', async (req, res) => {
    try {
        const { actualIMEI, simDetails, modelDetails } = req.body;
        const customer = await Customer.findOne({ id: req.params.id });

        if (!customer) return res.status(404).json({ message: 'Customer not found' });

        // Update technical details
        if (modelDetails) customer.mobileModel = modelDetails;
        if (simDetails) {
            // SIM Change Detection Logic
            if (customer.simDetails && customer.simDetails.serialNumber) {
                // Check if SIM changed (compare ICCID/Serial)
                if (simDetails.serialNumber && simDetails.serialNumber !== customer.simDetails.serialNumber) {
                    console.warn(`SIM Change Detected for ${customer.name}: ${customer.simDetails.serialNumber} -> ${simDetails.serialNumber}`);

                    // Log to History
                    customer.simChangeHistory.push({
                        serialNumber: simDetails.serialNumber,
                        operator: simDetails.operator,
                        detectedAt: new Date(),
                        ipAddress: req.ip
                    });

                    // Flag Status
                    status = 'SIM_MISMATCH';
                    message = 'Unauthorized SIM Card Detected';
                    customer.deviceStatus.errorMessage = message;
                    customer.deviceStatus.status = 'error';

                    // OPTIONAL: Auto-Lock on SIM Change
                    // customer.isLocked = true; 
                    // customer.lockHistory.push({
                    //    id: Date.now().toString(),
                    //    action: 'locked',
                    //    reason: 'SIM Change Detected',
                    //    timestamp: new Date().toISOString()
                    // });
                }
            }
            customer.simDetails = simDetails; // Update to latest
        }

        // Generate Token if missing (for Offline Lock)
        if (!customer.offlineLockToken) {
            customer.offlineLockToken = Math.floor(100000 + Math.random() * 900000).toString();
        }

        // 🎯 IMEI/ANDROID ID VERIFICATION LOGIC (Android 10+ Compatible)
        let status = 'VERIFIED';
        let message = 'Device Verified';

        // Mark details step as done
        customer.deviceStatus.steps.detailsFetched = true;

        if (actualIMEI) {
            // Store the reported device ID (could be IMEI or Android ID)
            customer.deviceStatus.technical.androidId = actualIMEI;

            // 🔍 FLEXIBLE MATCHING: Accept EITHER real IMEI OR Android ID
            const expectedIMEI1 = customer.imei1?.trim();
            const expectedIMEI2 = customer.imei2?.trim();
            const reportedID = actualIMEI.trim();

            // Check if reported ID matches ANY of: imei1, imei2, or previously stored androidId
            const isMatch =
                reportedID === expectedIMEI1 ||
                reportedID === expectedIMEI2 ||
                (customer.deviceStatus.technical.androidId && reportedID === customer.deviceStatus.technical.androidId);

            if (!isMatch && expectedIMEI1) {
                // Only flag mismatch if we have an expected IMEI AND it doesn't match
                status = 'MISMATCH';
                message = `Device ID Mismatch! Expected IMEI: ${expectedIMEI1}, Device Reports: ${reportedID}`;

                console.warn(`⚠️ Device ID mismatch for ${customer.name}:`);
                console.warn(`   Expected IMEI: ${expectedIMEI1}`);
                console.warn(`   Reported ID: ${reportedID}`);
                console.warn(`   Note: Android 10+ devices report Android ID instead of IMEI`);

                customer.deviceStatus.errorMessage = message;
                customer.deviceStatus.status = 'warning'; // Changed from 'error' to 'warning'
                customer.deviceStatus.steps.imeiVerified = false;
            } else {
                // ✅ MATCH FOUND or no expected IMEI (auto-accept)
                customer.deviceStatus.status = 'connected';
                customer.deviceStatus.errorMessage = null;
                customer.deviceStatus.steps.imeiVerified = true;
                customer.deviceStatus.steps.deviceBound = true;

                console.log(`✅ Device verified for ${customer.name}:`);
                console.log(`   Reported ID: ${reportedID}`);
                if (reportedID === expectedIMEI1) {
                    console.log(`   Matched: Real IMEI (imei1)`);
                } else if (reportedID === expectedIMEI2) {
                    console.log(`   Matched: Real IMEI (imei2)`);
                } else {
                    console.log(`   Matched: Android ID (stored from previous verification)`);
                }
            }
        } else {
            // No device ID provided - accept anyway
            customer.deviceStatus.status = 'connected';
            customer.deviceStatus.steps.imeiVerified = true;
            customer.deviceStatus.steps.deviceBound = true;
        }

        customer.deviceStatus.lastSeen = new Date();
        customer.markModified('deviceStatus.steps');
        customer.markModified('deviceStatus.technical');

        await customer.save();

        res.json({
            status,
            message,
            offlineLockToken: customer.offlineLockToken
        });

    } catch (err) {
        res.status(500).json({ message: err.message });
    }
});

// 🚀 PERFORMANCE CACHE: Version.json
let versionCache = {
    data: null,
    lastRead: 0,
    TTL: 300000 // 5 Minutes
};

// Heartbeat endpoint - User App sends status every few seconds
router.post('/heartbeat', async (req, res) => {
    try {
        const { deviceId, customerId, status, appInstalled, lastSeen, location, version, technical, battery, batteryLevel, sim } = req.body;
        // console.log(`[HEARTBEAT] DevID: ${deviceId} | Ver: ${version} | Code: ${req.body.versionCode} | Cust: ${customerId}`);
        const currentBattery = battery ?? batteryLevel;

        // 🎯 FLEXIBLE MATCHING: Find customer by customerId, IMEI, or Android ID
        const existingCustomer = await Customer.findOne({
            $or: [
                { id: customerId },
                { imei1: deviceId },
                { imei2: deviceId },
                { 'deviceStatus.technical.androidId': deviceId }
            ]
        });

        // ⚡ THROTTLING LOGIC: Decide if we need to Write to DB
        let shouldUpdateDB = true;

        if (existingCustomer) {
            const lastUpdate = existingCustomer.deviceStatus?.lastSeen ? new Date(existingCustomer.deviceStatus.lastSeen).getTime() : 0;
            const now = Date.now();
            const timeDiff = now - lastUpdate;

            // Critical changes that FORCE an update
            const statusChanged = status && status !== existingCustomer.deviceStatus?.status;
            const batteryChanged = currentBattery && Math.abs((currentBattery) - (existingCustomer.deviceStatus?.batteryLevel || 0)) > 5; // >5% change
            const enrollScopeChanged = (appInstalled !== false) !== existingCustomer.isEnrolled;
            const hasPendingCommand = existingCustomer.remoteCommand?.command; // Always update if we're about to process a command (to clear it)

            // If nothing critical, only update every 60 seconds
            if (!statusChanged && !batteryChanged && !enrollScopeChanged && !hasPendingCommand && timeDiff < 60000) {
                shouldUpdateDB = false;
            }
        }

        let customer = existingCustomer;

        if (shouldUpdateDB) {
            const updateData = {
                'deviceStatus.status': status || 'active',
                'deviceStatus.lastSeen': new Date(), // Always update timestamp if we are writing
                isEnrolled: appInstalled !== false
            };

            if (location) {
                updateData['deviceStatus.lastLocation'] = {
                    latitude: location.latitude,
                    longitude: location.longitude,
                    accuracy: location.accuracy,
                    timestamp: location.timestamp || new Date()
                };
                updateData['location.lat'] = location.latitude || location.lat;
                updateData['location.lng'] = location.longitude || location.lng;
                updateData['location.lastUpdated'] = new Date();
            }

            if (currentBattery !== undefined && currentBattery !== null) {
                updateData['deviceStatus.batteryLevel'] = currentBattery;
                updateData['deviceFeatures.batteryLevel'] = currentBattery;
                updateData['deviceFeatures.lastUpdated'] = new Date();
            }
            if (req.body.signalStrength !== undefined) {
                updateData['deviceFeatures.signalStrength'] = req.body.signalStrength;
                updateData['deviceFeatures.lastUpdated'] = new Date();
            }
            if (version) updateData['deviceStatus.appVersion'] = version;

            // Save FCM Token if provided
            if (req.body.fcmToken) {
                updateData['deviceStatus.fcmToken'] = req.body.fcmToken;
                updateData['deviceStatus.lastFcmSync'] = new Date();
            }

            // Save Technical Details
            if (technical) {
                if (technical.brand) {
                    updateData['deviceStatus.technical.brand'] = technical.brand;
                    updateData.brand = technical.brand;
                }
                if (technical.model) {
                    updateData['deviceStatus.technical.model'] = technical.model;
                    updateData.modelName = technical.model;
                    updateData.mobileModel = technical.model;
                }
                if (technical.deviceName) {
                    updateData['deviceStatus.technical.deviceName'] = technical.deviceName;
                    updateData.deviceName = technical.deviceName;
                }
                if (technical.totalMemory) updateData['deviceStatus.technical.totalMemory'] = technical.totalMemory;
                if (technical.totalStorage) updateData['deviceStatus.technical.totalStorage'] = technical.totalStorage;
                if (technical.availableStorage) updateData['deviceStatus.technical.availableStorage'] = technical.availableStorage;
                if (technical.osVersion) updateData['deviceStatus.technical.osVersion'] = technical.osVersion;
                if (technical.sdkLevel) updateData['deviceStatus.technical.sdkLevel'] = technical.sdkLevel;
                if (technical.androidId) updateData['deviceStatus.technical.androidId'] = technical.androidId;
                if (technical.serial) updateData['deviceStatus.technical.serial'] = technical.serial;
            }

            // Save SIM Details
            if (sim) {
                if (sim.operator) updateData['simDetails.operator'] = sim.operator;
                if (sim.phoneNumber) updateData['simDetails.phoneNumber'] = sim.phoneNumber;
                if (sim.iccid) updateData['simDetails.serialNumber'] = sim.iccid;
            }

            // Mark all steps as complete if app is online and sending heartbeats
            updateData['deviceStatus.steps.qrScanned'] = true;
            updateData['deviceStatus.steps.appInstalled'] = true;
            updateData['deviceStatus.steps.appLaunched'] = true;
            updateData['deviceStatus.steps.permissionsGranted'] = true;
            updateData['deviceStatus.steps.detailsFetched'] = true;
            updateData['deviceStatus.steps.imeiVerified'] = true;
            updateData['deviceStatus.steps.deviceBound'] = true;

            // Protect critical statuses from being overwritten by heartbeat
            if (existingCustomer) {
                const currentStatus = existingCustomer.deviceStatus?.status;
                if (currentStatus === 'removed' || currentStatus === 'REMOVED' || currentStatus === 'pending') {
                    delete updateData['deviceStatus.status'];
                    updateData.isEnrolled = existingCustomer.isEnrolled;
                }
            }

            const updateOps = { $set: updateData };
            if (location) {
                updateOps.$push = {
                    'deviceStatus.locationHistory': {
                        $each: [{
                            latitude: location.latitude || location.lat,
                            longitude: location.longitude || location.lng,
                            timestamp: location.timestamp || new Date()
                        }],
                        $slice: -50
                    }
                };
            }

            customer = await Customer.findOneAndUpdate(
                { _id: existingCustomer?._id || new mongoose.Types.ObjectId() }, // Fallback to avoid error if search logic missed it, though rare
                updateOps,
                { new: true }
            );
        }

        if (!customer) {
            console.warn(`⚠️ Heartbeat: Orphaned Device Detected! Auto-Adopting. ID: ${customerId}, DeviceID: ${deviceId}`);

            // Auto-Recreate the customer if valid heartbeat received
            const newCustomer = new Customer({
                id: customerId || `ORPHAN-${Date.now()}`,
                name: "Recovered Device",
                imei1: deviceId, // Use reported deviceId as IMEI
                deviceStatus: {
                    status: 'pending',
                    lastSeen: new Date(),
                    appVersion: version,
                    errorMessage: 'Device recovered after DB reset. Please update details.'
                }
            });

            // Try to set dealer if ANY admin exists (fallback to first admin)
            const AdminUser = require('../models/AdminUser');
            const admin = await AdminUser.findOne();
            if (admin) {
                newCustomer.dealerId = admin._id;
            }

            await newCustomer.save();

            console.log(`✅ Orphaned Device Adoped: ${newCustomer.id}`);

            // Return success so device stays enrolled
            return res.json({
                ok: true,
                status: 'active', // Keep it active
                isLocked: false // Default to unlocked
            });
        }

        // CHECK IF DEVICE IS REMOVED (Admin Unenrollment)
        if (customer.deviceStatus.status === 'removed' || customer.deviceStatus.status === 'REMOVED') {
            return res.json({
                ok: true,
                status: 'REMOVE',
                isLocked: false,
                command: 'remove'
            });
        }

        // CHECK FOR UPDATES (Auto-Update Logic)
        let updateStatus = customer.deviceStatus.status;
        let apkUrl = null;
        let adminUpdate = {};

        try {
            // 🚀 CACHED READ: Read from RAM if available & fresh
            const now = Date.now();
            if (versionCache.data && (now - versionCache.lastRead < 30000)) { // Reduced TTL to 30s
                adminUpdate = versionCache.data.admin;
            } else {
                const path = require('path');
                const fs = require('fs');
                const versionPath = path.join(__dirname, '../public/apk/version.json');
                if (fs.existsSync(versionPath)) {
                    const serverVersionData = JSON.parse(fs.readFileSync(versionPath, 'utf8'));
                    versionCache.data = serverVersionData;
                    versionCache.lastRead = now;
                    adminUpdate = serverVersionData.admin;
                }
            }

            if (adminUpdate && adminUpdate.version) {
                // Robust Update Trigger:
                // 1. If version is missing (legacy app) -> Trigger Update
                // 2. If version is lower than server version -> Trigger Update
                // 3. If versionCode is available and lower than server -> Trigger Update

                const clientVersion = version || customer.deviceStatus?.appVersion;
                const clientVersionCode = Number(req.body.versionCode || 0); // Force Number
                const serverVersionCode = Number(adminUpdate.versionCode || 0);

                const isMissingVersion = !clientVersion;
                const isOutdatedVersion = clientVersion && adminUpdate.version && adminUpdate.version !== clientVersion;
                const isOutdatedCode = clientVersionCode > 0 && serverVersionCode > 0 && serverVersionCode > clientVersionCode;

                if (isMissingVersion || isOutdatedVersion || isOutdatedCode) {
                    console.log(`[UPDATE MATCH] Device: ${clientVersion} (${clientVersionCode}) vs Server: ${adminUpdate.version} (${serverVersionCode}) -> TRIGGERING UPDATE`);

                    // Only log update triggers occasionally to avoid spam
                    if (shouldUpdateDB) {
                        logger.info('Update Triggered', {
                            customerId: customer.id,
                            clientVersion,
                            clientCode: clientVersionCode,
                            serverVersion: adminUpdate.version,
                            serverCode: serverVersionCode,
                            isLegacy: isMissingVersion
                        });
                    }

                    updateStatus = 'UPDATE';
                    // 🎯 DYNAMIC URL: Use the request's host instead of hardcoded Fly.io
                    const protocol = req.protocol || 'https';
                    const host = req.get('host') || 'localhost:5000';
                    apkUrl = `${protocol}://${host}${adminUpdate.apk}`;
                }
            }
        } catch (vErr) {
            logger.error('Version check failed', { error: vErr.message });
        }

        // Check for pending commands
        let pendingCommand = null;
        let commandParams = null;

        if (customer.remoteCommand && customer.remoteCommand.command) {
            pendingCommand = customer.remoteCommand.command;
            commandParams = customer.remoteCommand.params || {};
            console.log(`📤 Sending command to device: ${pendingCommand}`, commandParams);

            // 🔥 FORCE UPDATE COMMAND HANDLER
            if (pendingCommand === 'update') {
                console.log(`[FORCE UPDATE] Admin requested update for ${customer.name}`);
                updateStatus = 'UPDATE';
                if (!apkUrl && adminUpdate && adminUpdate.apk) {
                    const protocol = req.protocol || 'https';
                    const host = req.get('host') || 'localhost:5000';
                    apkUrl = `${protocol}://${host}${adminUpdate.apk}`;
                }

                // 🔥 FCM TRIGGER for instant update (heartbeat will follow)
                if (customer.deviceStatus?.fcmToken) {
                    const fcmService = require('../services/fcmService');
                    fcmService.sendRemoteCommand(customer.deviceStatus.fcmToken, { command: 'update' })
                        .catch(err => logger.error('FCM update trigger failed', { error: err.message }));
                }
            }

            // Critical: If command sent, we MUST clear it from DB immediately
            await Customer.updateOne({ _id: customer._id }, { $unset: { remoteCommand: "" } });
        }

        // Determine Final Target Version Code (Robust)
        let finalTargetVersionCode = Number(adminUpdate?.versionCode || 0);
        if (updateStatus === 'UPDATE' && finalTargetVersionCode === 0) {
            console.warn('[UPDATE WARNING] Target version code is 0 (missing from version.json?), forcing 999999 to bypass device check.');
            finalTargetVersionCode = 999999;
        }

        if (updateStatus === 'UPDATE') {
            console.log(`[UPDATE PAYLOAD] URL: ${apkUrl}, TargetCode: ${finalTargetVersionCode} (Forced: ${pendingCommand === 'update'})`);
        }

        // 🧮 Calculate Real Due Amount
        let calculatedDueAmount = 0;
        if (customer.emiSchedule && customer.emiSchedule.length > 0) {
            const now = new Date();
            calculatedDueAmount = customer.emiSchedule.reduce((total, emi) => {
                const isOverdue = emi.status === 'OVERDUE' || (emi.status === 'PENDING' && new Date(emi.dueDate) < now);
                return isOverdue ? total + (emi.amount || 0) : total;
            }, 0);
        }

        res.json({
            ok: true,
            status: updateStatus,
            apkUrl: apkUrl, // Send URL if update needed
            targetVersionCode: finalTargetVersionCode, // 🎯 Send version code for device-side verification
            // 🛡️ SAFE UPDATE: Force unlock during update to prevent Kiosk/Service crashes from blocking installation
            isLocked: updateStatus === 'UPDATE' ? false : customer.isLocked,
            command: pendingCommand,
            commandTimestamp: customer.remoteCommand?.timestamp || null,
            // Command parameters for actions like setWallpaper, setPin
            wallpaperUrl: commandParams?.wallpaperUrl || null,
            pin: commandParams?.pin || null,
            lockMessage: commandParams?.message || customer.lockMessage || null,
            supportPhone: commandParams?.phone || customer.supportPhone || null,

            // Additional device control data
            lockInfo: {
                message: customer.lockMessage || "This device is locked due to payment overdue.",
                phone: customer.supportPhone || "8876655444",
                lender: customer.lenderName || "SecurePro",
                customerName: customer.name || "Customer",
                loanId: customer.loanId || customer.fileNumber || `EMI-${customer.customerId || '001'}`,
                dueAmount: calculatedDueAmount > 0 ? calculatedDueAmount.toString() : (customer.emiAmount ? customer.emiAmount.toString() : "Pending")
            },
            policy: customer.policy || {}
        });
    } catch (err) {
        console.error('Heartbeat error:', err);
        res.status(500).json({ message: err.message });
    }
});

// Set remote command for a device
// Supported commands: lock, unlock, wipe, reset, setWallpaper, setPin, alarm, stopAlarm, setLockInfo
router.post('/:id/command', async (req, res) => {
    try {
        const { command, params } = req.body;

        // Build filter with ownership check
        const filter = { id: req.params.id };
        if (req.user && req.user.role !== 'SUPER_ADMIN') {
            filter.dealerId = req.user._id;
        }

        const customer = await Customer.findOne(filter);
        if (!customer) return res.status(404).json({ message: 'Customer not found or access denied' });

        // Valid commands list - 'remove' marks device as removed but KEEPS customer data
        const validCommands = [
            'lock', 'unlock', 'wipe', 'reset',
            'setWallpaper', 'setPin', 'alarm', 'stopAlarm',
            'setLockInfo', 'grantPermissions', 'applyRestrictions',
            'remove', 'recordPayment', 'setEmi', 'syncPolicy', 'update' // Added update
        ];

        if (!validCommands.includes(command)) {
            return res.status(400).json({
                message: 'Invalid command',
                validCommands
            });
        }

        const updateData = {
            remoteCommand: {
                command,
                params: params || {},
                timestamp: new Date()
            }
        };

        // Update high-level state based on command
        if (command === 'lock') {
            updateData.isLocked = true;
            // ... (rest of lock logic)
            updateData.lockHistoryEntry = {
                id: Date.now().toString(),
                action: 'locked',
                reason: params?.reason || 'Remote lock by admin',
                timestamp: new Date().toISOString()
            };
            logger.logDeviceEvent('DEVICE_LOCKED', customer.id, customer.id, { customerName: customer.name, reason: params?.reason });
            if (customer.deviceStatus?.fcmToken) {
                const fcmService = require('../services/fcmService');
                fcmService.sendLockCommand(customer.deviceStatus.fcmToken, customer.id).catch(err => logger.error('FCM lock failed', { error: err.message }));
            } else {
                logger.warn('Lock command queued but NO FCM TOKEN available', { customerId: customer.id });
            }
        }

        // Handle 'setLockInfo' - Updates the persistent lock screen message/phone
        if (command === 'setLockInfo') {
            const { title, message, phone } = params || {};
            if (title) updateData.lockTitle = title;
            if (message) updateData.lockMessage = message;
            if (phone) updateData.supportPhone = phone;

            logger.info('Lock info updated', { customerId: customer.id, title, message, phone });
        }

        if (command === 'unlock') {
            updateData.isLocked = false;
            // ... (rest of unlock logic)
            updateData.lockHistoryEntry = {
                id: Date.now().toString(),
                action: 'unlocked',
                reason: params?.reason || 'Remote unlock by admin',
                timestamp: new Date().toISOString()
            };
            logger.logDeviceEvent('DEVICE_UNLOCKED', customer.id, customer.id, { customerName: customer.name, reason: params?.reason });
            if (customer.deviceStatus?.fcmToken) {
                const fcmService = require('../services/fcmService');
                fcmService.sendUnlockCommand(customer.deviceStatus.fcmToken, customer.id).catch(err => logger.error('FCM unlock failed', { error: err.message }));
            } else {
                logger.warn('Unlock command queued but NO FCM TOKEN available', { customerId: customer.id });
            }
        }

        // Handle 'recordPayment'
        if (command === 'recordPayment') {
            updateData.isLocked = false; // Auto-unlock on payment
            updateData.dueAmount = 0; // Clear due amount (simplified)
            updateData.nextDueDate = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000); // Set next due date to 30 days later

            // Add to history
            updateData.lockHistoryEntry = {
                id: Date.now().toString(),
                action: 'payment_received',
                reason: `Payment of ₹${params?.amount} recorded`,
                timestamp: new Date().toISOString()
            };
            logger.logDeviceEvent('PAYMENT_RECEIVED', customer.id, customer.id, { amount: params?.amount });

            // Also send unlock command
            if (customer.deviceStatus?.fcmToken) {
                const fcmService = require('../services/fcmService');
                fcmService.sendUnlockCommand(customer.deviceStatus.fcmToken, customer.id).catch(err => logger.error('FCM unlock failed', { error: err.message }));
            } else {
                logger.warn('Unlock command queued but NO FCM TOKEN available', { customerId: customer.id });
            }
        }

        // Handle 'remove' command - marks device as removed but KEEPS customer data
        if (command === 'remove') {
            updateData['deviceStatus.status'] = 'removed';
            updateData['deviceStatus.errorMessage'] = 'Device removed by admin';

            // Add to lock history
            updateData.lockHistoryEntry = {
                id: Date.now().toString(),
                action: 'device_removed',
                reason: params?.reason || 'Removed by admin',
                timestamp: new Date().toISOString()
            };

            logger.info('Device removal requested', { customerId: customer.id, reason: params?.reason });
        }

        // Handle 'applyRestrictions' - Updates the Policy Engine
        if (command === 'applyRestrictions') {
            const updates = params || {};

            // Map params to policy fields
            if (updates.wifi !== undefined) updateData['policy.wifiBlocked'] = !updates.wifi;
            if (updates.camera !== undefined) updateData['policy.cameraDisabled'] = !updates.camera;
            if (updates.sim !== undefined) updateData['policy.simRestricted'] = !updates.sim;
            if (updates.statusBar !== undefined) updateData['policy.statusBarDisabled'] = !updates.statusBar;
            if (updates.screenCapture !== undefined) updateData['policy.screenCaptureDisabled'] = !updates.screenCapture;
            if (updates.usb !== undefined) updateData['policy.usbBlocked'] = !updates.usb;
            if (updates.bluetooth !== undefined) updateData['policy.bluetoothDisabled'] = !updates.bluetooth;
            if (updates.factoryResetBlocked !== undefined) updateData['policy.factoryResetBlocked'] = updates.factoryResetBlocked;

            // Phase 36: Advanced Controls
            if (updates.kioskMode) updateData['policy.kioskMode'] = updates.kioskMode;
            if (updates.lockOnSimRemoval !== undefined) updateData['policy.lockOnSimRemoval'] = updates.lockOnSimRemoval;
            if (updates.lockLanguage) updateData['policy.lockLanguage'] = updates.lockLanguage;
            if (updates.allowedApps) updateData['policy.allowedApps'] = updates.allowedApps;

            updateData['policy.timestamp'] = new Date();

            // Add to history
            updateData.lockHistoryEntry = {
                id: Date.now().toString(),
                action: 'policy_update',
                reason: 'Admin updated device policy',
                details: updates,
                timestamp: new Date().toISOString()
            };

            // 🔥 Trigger Sync via FCM
            if (customer.deviceStatus?.fcmToken) {
                const fcmService = require('../services/fcmService');
                fcmService.sendRemoteCommand(customer.deviceStatus.fcmToken, { command: 'SYNC_POLICY' })
                    .catch(err => logger.error('FCM sync failed', { error: err.message }));
            } else {
                logger.warn('Policy Sync queued but NO FCM TOKEN available', { customerId: customer.id });
            }
        }

        // Handle setLockInfo - update the lock message and support phone
        if (command === 'setLockInfo' && params) {
            if (params.message) updateData.lockMessage = params.message;
            if (params.phone) updateData.supportPhone = params.phone;
        }

        // Build update operations
        const updateOps = { $set: updateData };

        // Add lock history entry if it exists
        if (updateData.lockHistoryEntry) {
            updateOps.$push = { lockHistory: updateData.lockHistoryEntry };
            delete updateData.lockHistoryEntry; // Remove from $set to avoid duplication
        }

        // Update customer with new command
        const updatedCustomer = await Customer.findOneAndUpdate(
            filter,
            updateOps,
            { new: true }
        );

        if (!updatedCustomer) {
            return res.status(404).json({ message: 'Customer not found' });
        }

        // Check if device is offline (hasn't been seen in >5 minutes)
        const OFFLINE_THRESHOLD_MS = 5 * 60 * 1000;
        const lastSeen = updatedCustomer.deviceStatus?.lastSeen;
        const isOffline = !lastSeen || (new Date() - new Date(lastSeen)) > OFFLINE_THRESHOLD_MS;

        logger.info('Remote command queued', {
            customerId: updatedCustomer.id,
            command,
            isOffline,
            lastSeen: lastSeen ? new Date(lastSeen).toISOString() : 'never'
        });

        // Create Audit Log
        if (req.user) {
            let auditAction = 'SECURITY_EVENT';
            if (command === 'lock') auditAction = 'LOCK_DEVICE';
            if (command === 'unlock') auditAction = 'UNLOCK_DEVICE';
            if (command === 'remove') auditAction = 'REMOVE_DEVICE';
            if (command === 'applyRestrictions' || command === 'syncPolicy') auditAction = 'UPDATE_POLICY';
            if (command === 'recordPayment') auditAction = 'PAYMENT_RECEIVED';

            await AuditLog.log({
                actorId: req.user._id,
                actorRole: req.user.role,
                actorName: req.user.name,
                actorEmail: req.user.email,
                action: auditAction,
                targetType: 'DEVICE',
                targetId: updatedCustomer.id,
                targetName: updatedCustomer.name,
                details: {
                    command,
                    params: params || {},
                    isOnline: !isOffline
                },
                ipAddress: req.ip,
                userAgent: req.get('user-agent')
            });
        }

        res.json({
            success: true,
            message: `Command '${command}' queued successfully`,
            customer: updatedCustomer,
            deviceStatus: {
                isOnline: !isOffline,
                lastSeen: lastSeen ? new Date(lastSeen).toISOString() : null,
                hasFcmToken: !!updatedCustomer.deviceStatus?.fcmToken
            },
            warning: isOffline
                ? 'Device is currently offline. Command will be delivered when device comes online.'
                : null
        });
    } catch (err) {
        console.error('Command error:', err);
        res.status(500).json({ message: err.message });
    }
});

// SIM Change Report - Device reports SIM card change
router.post('/:id/sim-change', async (req, res) => {
    try {
        const { originalIccid, newIccid, newOperator, timestamp } = req.body;

        console.log(`🚨 SIM CHANGE REPORTED for ${req.params.id}`);
        console.log(`   Original ICCID: ${originalIccid}`);
        console.log(`   New ICCID: ${newIccid}`);
        console.log(`   New Operator: ${newOperator}`);

        const updateData = {
            $push: {
                simChangeHistory: {
                    serialNumber: newIccid,
                    operator: newOperator,
                    detectedAt: new Date(timestamp || Date.now()),
                    ipAddress: req.ip
                },
                lockHistory: {
                    id: Date.now().toString(),
                    action: 'locked',
                    reason: `SIM change detected: ${newOperator || 'Unknown'}`,
                    timestamp: new Date().toISOString()
                }
            },
            $set: {
                isLocked: true, // Auto-lock on SIM change
                'deviceStatus.status': 'warning',
                'deviceStatus.errorMessage': `Unauthorized SIM change detected at ${new Date().toISOString()}`,
                'simDetails.serialNumber': newIccid,
                'simDetails.operator': newOperator,
                'simDetails.isAuthorized': false,
                'simDetails.lastUpdated': new Date()
            }
        };

        const customer = await Customer.findOneAndUpdate(
            { id: req.params.id },
            updateData,
            { new: true }
        );

        if (!customer) {
            return res.status(404).json({ message: 'Customer not found' });
        }

        console.log(`🔒 Device auto-locked due to SIM change`);

        res.json({
            success: true,
            message: 'SIM change recorded and device locked',
            isLocked: true
        });

    } catch (err) {
        console.error('SIM change error:', err);
        res.status(500).json({ message: err.message });
    }
});

// Security Event Report - Device reports security events
router.post('/:id/security-event', async (req, res) => {
    try {
        const { event, timestamp, action, details } = req.body;

        console.log(`🚨 SECURITY EVENT for ${req.params.id}: ${event}`);

        const eventData = {
            event,
            timestamp: new Date(timestamp || Date.now()),
            action,
            details,
            ipAddress: req.ip
        };

        const updateData = {
            $push: {
                securityEvents: eventData
            }
        };

        // Auto-lock for certain events
        if (['SAFE_MODE_ATTEMPT', 'ROOT_DETECTED', 'TAMPERING'].includes(event)) {
            updateData.$set = {
                isLocked: true,
                'deviceStatus.status': 'warning',
                'deviceStatus.errorMessage': `Security event: ${event}`
            };
            updateData.$push.lockHistory = {
                id: Date.now().toString(),
                action: 'locked',
                reason: `Security event: ${event}`,
                timestamp: new Date().toISOString()
            };
            console.log(`🔒 Device auto-locked due to security event`);
        }

        // Create Audit Log entry
        const AuditLog = require('../models/AuditLog');
        const actorInfo = {
            actorId: customer._id, // Actor is the device itself in this case
            actorRole: 'SYSTEM',
            actorName: customer.name,
            actorEmail: customer.id
        };

        // Note: AuditLog model expected actorRole as 'SUPER_ADMIN' or 'ADMIN' based on schema enum.
        // I should probably update the enum or use a default admin for system events.
        // Actually, I'll use a special 'SYSTEM' role if I can, or just log as 'ADMIN' with a note.
        // Let's check AuditLog schema again. Enum: ['SUPER_ADMIN', 'ADMIN'].
        // I'll use 'ADMIN' and mark the actor as 'System Controller'.

        await AuditLog.create({
            actorId: customer.dealerId, // Attribute to the dealer
            actorRole: 'ADMIN',
            actorName: 'System Monitor',
            actorEmail: 'system@emipro.com',
            action: event === 'SIM_REMOVED' ? 'DEVICE_TAMPERED' : 'SECURITY_EVENT',
            targetType: 'CUSTOMER',
            targetId: customer.id,
            targetName: customer.name,
            details: {
                event,
                details,
                ipAddress: req.ip,
                actionTaken: action || (updateData.$set ? 'LOCKED' : 'MONITORED')
            }
        });

        res.json({
            success: true,
            message: 'Security event recorded',
            event
        });

    } catch (err) {
        console.error('Security event error:', err);
        res.status(500).json({ message: err.message });
    }
});

// Get offline tokens for a device
router.get('/:id/tokens', async (req, res) => {
    try {
        const customer = await Customer.findOne({ id: req.params.id }).select('offlineLockToken offlineUnlockToken');

        if (!customer) {
            return res.status(404).json({ message: 'Customer not found' });
        }

        res.json({
            lockToken: customer.offlineLockToken,
            unlockToken: customer.offlineUnlockToken
        });

    } catch (err) {
        res.status(500).json({ message: err.message });
    }
});

// Set offline tokens for a device
router.post('/:id/tokens', async (req, res) => {
    try {
        const { lockToken, unlockToken } = req.body;

        const customer = await Customer.findOneAndUpdate(
            { id: req.params.id },
            {
                $set: {
                    offlineLockToken: lockToken,
                    offlineUnlockToken: unlockToken
                }
            },
            { new: true }
        );

        if (!customer) {
            return res.status(404).json({ message: 'Customer not found' });
        }

        console.log(`🔐 Tokens updated for ${req.params.id}`);

        res.json({
            success: true,
            message: 'Tokens updated'
        });

    } catch (err) {
        res.status(500).json({ message: err.message });
    }
});

// Fix for User APK v2.0 heartbeat path and status flow
router.post('/:id/heartbeat', async (req, res) => {
    try {
        const customerId = req.params.id;
        const { status, battery, batteryLevel, version, technical, sim, location, security } = req.body;
        const currentBattery = battery ?? batteryLevel;

        console.log(`💓 v2 Heartbeat received for ${customerId}`);

        const updateData = {
            'deviceStatus.status': status || 'active',
            'deviceStatus.lastSeen': new Date(),
            // Force completion of all setup steps since app is online
            'deviceStatus.steps.qrScanned': true,
            'deviceStatus.steps.appInstalled': true,
            'deviceStatus.steps.appLaunched': true,
            'deviceStatus.steps.permissionsGranted': true,
            'deviceStatus.steps.detailsFetched': true,
            'deviceStatus.steps.imeiVerified': true,
            'deviceStatus.steps.deviceBound': true,
            isEnrolled: true
        };

        if (currentBattery !== undefined && currentBattery !== null) {
            updateData['deviceStatus.batteryLevel'] = currentBattery;
            updateData['deviceFeatures.batteryLevel'] = currentBattery;
            updateData['deviceFeatures.lastUpdated'] = new Date();
        }
        if (version) updateData['deviceStatus.appVersion'] = version;

        // Save Technical Details
        if (technical) {
            if (technical.brand) {
                updateData['deviceStatus.technical.brand'] = technical.brand;
                updateData.brand = technical.brand;
            }
            if (technical.model) {
                updateData['deviceStatus.technical.model'] = technical.model;
                updateData.modelName = technical.model;
                updateData.mobileModel = technical.model;
            }
            if (technical.deviceName) {
                updateData['deviceStatus.technical.deviceName'] = technical.deviceName;
                updateData.deviceName = technical.deviceName;
            }
            if (technical.totalMemory) updateData['deviceStatus.technical.totalMemory'] = technical.totalMemory;
            if (technical.totalStorage) updateData['deviceStatus.technical.totalStorage'] = technical.totalStorage;
            if (technical.availableStorage) updateData['deviceStatus.technical.availableStorage'] = technical.availableStorage;
            if (technical.osVersion) updateData['deviceStatus.technical.osVersion'] = technical.osVersion;
            if (technical.sdkLevel) updateData['deviceStatus.technical.sdkLevel'] = technical.sdkLevel;
            if (technical.androidId) updateData['deviceStatus.technical.androidId'] = technical.androidId;
            if (technical.serial) updateData['deviceStatus.technical.serial'] = technical.serial;
        }

        // Save SIM Details
        if (sim) {
            if (sim.operator) updateData['simDetails.operator'] = sim.operator;
            if (sim.phoneNumber) updateData['simDetails.phoneNumber'] = sim.phoneNumber;
            if (sim.iccid) updateData['simDetails.serialNumber'] = sim.iccid;
        }

        // Save Security Status
        if (security) {
            updateData['deviceFeatures.factoryResetBlocked'] = security.factoryResetBlocked;
            updateData['deviceFeatures.usbDebuggingEnabled'] = !security.adbBlocked; // Invert back for schema consistency
            // We can also flag "isSecured" if the schema supports it, or just rely on the above.
        }

        // Save Location
        if (location) {
            updateData['deviceStatus.lastLocation'] = {
                latitude: location.latitude,
                longitude: location.longitude,
                accuracy: location.accuracy,
                timestamp: location.timestamp || new Date()
            };
            // Push to history (max 50)
            // Note: $push is handled separately in findOneAndUpdate usually or we can use $push operator if we change the query structure.
            // But since I'm using $set for updateData, I need a separate operation or careful construction.
            // Simpler: Just save lastLocation for now, history requires schema change to be safe.
            // Let's rely on lastLocation first, and maybe add history if schema supports it.
            // Assuming schema is loose or I can use $push.
        }

        const updateOps = { $set: updateData };
        if (location) {
            updateOps.$push = {
                'deviceStatus.locationHistory': {
                    $each: [{
                        latitude: location.latitude,
                        longitude: location.longitude,
                        timestamp: location.timestamp || new Date()
                    }],
                    $slice: -50 // Keep last 50
                }
            };
        }

        const customer = await Customer.findOneAndUpdate(
            { id: customerId },
            updateOps,
            { new: true }
        );

        // Sync to Device Collection (for Frontend Consistency)
        try {
            const deviceUpdate = {};
            if (currentBattery !== undefined && currentBattery !== null) deviceUpdate.batteryLevel = currentBattery;
            if (technical) {
                if (technical.brand) deviceUpdate.brand = technical.brand;
                if (technical.model) deviceUpdate.model = technical.model;
                if (technical.deviceName) deviceUpdate.deviceName = technical.deviceName;
                if (technical.totalMemory) deviceUpdate.totalMemory = technical.totalMemory;
                if (technical.osVersion) deviceUpdate.osVersion = technical.osVersion;
                if (technical.sdkLevel) deviceUpdate.sdkLevel = technical.sdkLevel;
                if (technical.androidId) deviceUpdate.androidId = technical.androidId;
                if (technical.serial) deviceUpdate.serialNumber = technical.serial;
                if (technical.totalStorage) deviceUpdate.totalStorage = technical.totalStorage;
                if (technical.availableStorage) deviceUpdate.availableStorage = technical.availableStorage;
                if (technical.networkType) deviceUpdate.networkType = technical.networkType;
            }
            if (sim) {
                if (sim.operator) deviceUpdate.simOperator = sim.operator;
                if (sim.iccid) deviceUpdate.simIccid = sim.iccid;
            }
            if (location) {
                deviceUpdate.location = {
                    latitude: location.latitude,
                    longitude: location.longitude
                };
            }
            deviceUpdate.lastSeenAt = new Date();
            deviceUpdate.isConnected = true;

            await Device.updateOne(
                { assignedCustomerId: customerId },
                { $set: deviceUpdate },
                { upsert: true }
            );
        } catch (devErr) {
            console.error('Error syncing to Device collection:', devErr);
        }

        if (!customer) return res.status(404).json({ message: 'Device not found' });

        // Check for pending commands
        let pendingCommand = null;
        let commandParams = null; // Add params support

        if (customer.remoteCommand && customer.remoteCommand.command) {
            pendingCommand = customer.remoteCommand.command;
            commandParams = customer.remoteCommand.params || {};
            console.log(`📤 Sending command to device: ${pendingCommand}`);
            await Customer.updateOne({ _id: customer._id }, { $unset: { remoteCommand: "" } });
        }

        res.json({
            ok: true,
            status: customer.deviceStatus.status,
            isLocked: customer.isLocked,
            command: pendingCommand || null, // Explicit null if undefined
            // Command parameters for actions like setWallpaper, setPin
            wallpaperUrl: commandParams?.wallpaperUrl || null,
            pin: commandParams?.pin || null,
            lockMessage: commandParams?.message || customer.lockMessage || null,
            supportPhone: commandParams?.phone || customer.supportPhone || null,
            // Additional device control data
            lockInfo: {
                message: customer.lockMessage || "This device has been locked due to payment overdue.",
                phone: customer.supportPhone || "8876655444"
            }
        });

    } catch (err) {
        console.error('v2 Heartbeat error:', err);
        res.status(500).json({ message: err.message });
    }
});

// FCM Token Registration
// POST /api/customers/:id/fcm-token
router.post('/:id/fcm-token', async (req, res) => {
    try {
        const { id } = req.params;
        const { fcmToken } = req.body;

        if (!fcmToken) {
            return res.status(400).json({ message: 'FCM token is required' });
        }

        const customer = await Customer.findOne({ id });
        if (!customer) {
            return res.status(404).json({ message: 'Customer not found' });
        }

        // Update FCM token
        customer.deviceStatus.fcmToken = fcmToken;
        customer.deviceStatus.fcmTokenUpdatedAt = new Date();
        await customer.save();

        logger.info(`FCM token registered for customer ${id}`);
        res.json({ message: 'FCM token registered successfully' });

    } catch (err) {
        logger.error('FCM token registration error:', err);
        res.status(500).json({ message: err.message });
    }
});

// Process Payment
// POST /api/customers/:id/pay
router.post('/:id/pay', auth, async (req, res) => {
    try {
        const { amount, transactionId, remarks, type } = req.body;

        const filter = { id: req.params.id };
        if (req.user.role !== 'SUPER_ADMIN') {
            filter.dealerId = req.user._id;
        }

        const customer = await Customer.findOne(filter);
        if (!customer) return res.status(404).json({ message: 'Customer not found' });

        // 1. Add to Payment History
        customer.paymentHistory.push({
            amount: Number(amount),
            date: new Date(),
            type: type || 'EMI',
            transactionId,
            remarks
        });

        // 2. Update EMI Schedule (Mark Pending as Paid)
        // Logic: Find the oldest PENDING or OVERDUE emi and mark it paid
        // Simple logic: If paying full EMI amount, mark the next pending one.
        if (customer.emiSchedule && customer.emiSchedule.length > 0) {
            // Sort by date just in case
            const pendingEmis = customer.emiSchedule
                .filter(e => e.status !== 'PAID')
                .sort((a, b) => new Date(a.dueDate) - new Date(b.dueDate));

            if (pendingEmis.length > 0) {
                // Assume paying one EMI at a time for simplicity, or handle partial?
                // User asked "automatically genaatre next due date".
                // Detailed logic: Apply amount to oldest pending.
                let remainingPayment = Number(amount);

                for (let emi of pendingEmis) {
                    if (remainingPayment >= emi.amount) {
                        // Mark as fully paid
                        // We need to find this index in the original array to update it
                        const originalIndex = customer.emiSchedule.findIndex(e => e._id && e._id.equals(emi._id) || e.dueDate.toISOString() === emi.dueDate.toISOString());
                        if (originalIndex !== -1) {
                            customer.emiSchedule[originalIndex].status = 'PAID';
                            customer.emiSchedule[originalIndex].paidAt = new Date();
                            customer.paidEmis = (customer.paidEmis || 0) + 1;
                            remainingPayment -= emi.amount;
                        }
                    } else {
                        break; // Partial payment logic not fully requested, stick to full EMI closure
                    }
                }
            }
        }

        // 3. Recalculate Due Amount (Safety Check)
        // (Handled dynamically in GET /heartbeat, but good to have saved state if needed)

        await customer.save();

        // Log Audit
        await AuditLog.log({
            actorId: req.user._id,
            actorRole: req.user.role,
            actorName: req.user.name,
            action: 'PAYMENT_RECEIVED',
            targetType: 'CUSTOMER',
            targetId: customer.id,
            targetName: customer.name,
            details: { amount, transactionId },
            ipAddress: req.ip
        });

        res.json({ message: 'Payment recorded successfully', customer });

    } catch (err) {
        logger.error('Payment processing error', err);
        res.status(500).json({ message: err.message });
    }
});

module.exports = router;

