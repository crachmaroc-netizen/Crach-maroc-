const User = require('../models/User');

// ──────────────────────────────────────────────────────────────────────────────
// CRITICAL SECURITY NOTE:
// ALL routes in this file are mounted under /api/admin in server.js
// with verifyToken already applied at the router level.
// requireAdmin is applied per-route as a second layer to enforce role === 'admin'.
// Role is read from the DATABASE (via verifyToken), NOT from the JWT claim.
// A user cannot escalate privileges by forging a token with role:'admin'.
// ──────────────────────────────────────────────────────────────────────────────

// ─── Helper: Format validation errors ─────────────────────────────────────────
function handleValidationErrors(req, res) {
  const errors = validationResult(req);
  if (!errors.isEmpty()) {
    return res.status(400).json({
      error: 'Validation failed',
      details: errors.array().map((e) => ({ field: e.path, message: e.msg })),
    });
  }
  return null;
}

// ─── Helper: Log admin actions ─────────────────────────────────────────────────
function logAdminAction(adminUsername, action, target) {
  console.log(
    `🔐 ADMIN ACTION | Admin: ${adminUsername} | Action: ${action} | Target: ${target} | Time: ${new Date().toISOString()}`
  );
}

// ──────────────────────────────────────────────────────────────────────────────
// GET /api/admin/dashboard
// Returns overview stats for the admin panel
// ──────────────────────────────────────────────────────────────────────────────
router.get('/dashboard', requireAdmin, async (req, res) => {
  try {
    const [
      totalUsers,
      bannedUsers,
      adminUsers,
      topWinners,
      recentUsers,
    ] = await Promise.all([
      User.countDocuments({ role: 'user' }),
      User.countDocuments({ isBanned: true }),
      User.countDocuments({ role: 'admin' }),
      User.find({ role: 'user' })
        .sort({ totalWon: -1 })
        .limit(5)
        .select('username totalWon totalWagered gamesPlayed balance'),
      User.find()
        .sort({ createdAt: -1 })
        .limit(10)
        .select('username email balance role isBanned createdAt lastLogin'),
    ]);

    // Total virtual coins in circulation
    const balanceAgg = await User.aggregate([
      { $match: { isBanned: false } },
      { $group: { _id: null, totalBalance: { $sum: '$balance' }, totalWagered: { $sum: '$totalWagered' } } },
    ]);

    const totals = balanceAgg[0] || { totalBalance: 0, totalWagered: 0 };

    return res.status(200).json({
      stats: {
        totalUsers,
        bannedUsers,
        adminUsers,
        totalCoinsInCirculation: totals.totalBalance,
        totalWageredPlatform: totals.totalWagered,
      },
      topWinners,
      recentUsers,
    });
  } catch (err) {
    console.error('Dashboard error:', err);
    return res.status(500).json({ error: 'Error fetching dashboard data.' });
  }
});

// ──────────────────────────────────────────────────────────────────────────────
// GET /api/admin/users
// Paginated user list with search
// ──────────────────────────────────────────────────────────────────────────────
router.get('/users', requireAdmin, async (req, res) => {
  try {
    const page = Math.max(1, parseInt(req.query.page) || 1);
    const limit = Math.min(50, Math.max(1, parseInt(req.query.limit) || 20));
    const search = req.query.search?.trim() || '';
    const filterBanned = req.query.banned === 'true';

    // Build query
    const query = {};
    if (search) {
      query.$or = [
        { username: { $regex: search, $options: 'i' } },
        { email: { $regex: search, $options: 'i' } },
      ];
    }
    if (filterBanned) query.isBanned = true;

    const [users, total] = await Promise.all([
      User.find(query)
        .select('-password -clientSeed -betHistory')
        .sort({ createdAt: -1 })
        .skip((page - 1) * limit)
        .limit(limit),
      User.countDocuments(query),
    ]);

    return res.status(200).json({
      users,
      pagination: {
        total,
        page,
        limit,
        totalPages: Math.ceil(total / limit),
      },
    });
  } catch (err) {
    console.error('Get users error:', err);
    return res.status(500).json({ error: 'Error fetching users.' });
  }
});

// ──────────────────────────────────────────────────────────────────────────────
// POST /api/admin/coins/add
// Add virtual coins to a user by email
// Body: { email: string, amount: number, reason?: string }
// ──────────────────────────────────────────────────────────────────────────────
router.post(
  '/coins/add',
  requireAdmin,
  [
    body('email').isEmail().normalizeEmail().withMessage('Valid email required'),
    body('amount')
      .isInt({ min: 1, max: 1_000_000 })
      .withMessage('Amount must be between 1 and 1,000,000'),
    body('reason').optional().trim().isLength({ max: 200 }),
  ],
  async (req, res) => {
    const validationError = handleValidationErrors(req, res);
    if (validationError !== null) return;

    try {
      const { email, amount, reason = 'Admin credit' } = req.body;

      const user = await User.findOne({ email });
      if (!user) {
        return res.status(404).json({ error: `No user found with email: ${email}` });
      }

      // Prevent adding coins to banned users
      if (user.isBanned) {
        return res.status(400).json({ error: 'Cannot add coins to a banned account.' });
      }

      const previousBalance = user.balance;
      user.balance += parseInt(amount, 10);
      await user.save();

      logAdminAction(req.user.username, `ADD_COINS(+${amount})`, `${email} | Reason: ${reason}`);

      return res.status(200).json({
        message: `Successfully added ${amount} coins to ${user.username}.`,
        user: {
          id: user._id,
          username: user.username,
          email: user.email,
          previousBalance,
          newBalance: user.balance,
          delta: amount,
        },
      });
    } catch (err) {
      console.error('Add coins error:', err);
      return res.status(500).json({ error: 'Server error adding coins.' });
    }
  }
);

// ──────────────────────────────────────────────────────────────────────────────
// POST /api/admin/coins/remove
// Remove virtual coins from a user by email
// Body: { email: string, amount: number, reason?: string }
// ──────────────────────────────────────────────────────────────────────────────
router.post(
  '/coins/remove',
  requireAdmin,
  [
    body('email').isEmail().normalizeEmail().withMessage('Valid email required'),
    body('amount')
      .isInt({ min: 1, max: 1_000_000 })
      .withMessage('Amount must be between 1 and 1,000,000'),
    body('reason').optional().trim().isLength({ max: 200 }),
  ],
  async (req, res) => {
    const validationError = handleValidationErrors(req, res);
    if (validationError !== null) return;

    try {
      const { email, amount, reason = 'Admin deduction' } = req.body;

      const user = await User.findOne({ email });
      if (!user) {
        return res.status(404).json({ error: `No user found with email: ${email}` });
      }

      const deductAmount = Math.min(parseInt(amount, 10), user.balance); // Can't go below 0
      const previousBalance = user.balance;
      user.balance = Math.max(0, user.balance - parseInt(amount, 10));
      await user.save();

      logAdminAction(req.user.username, `REMOVE_COINS(-${deductAmount})`, `${email} | Reason: ${reason}`);

      return res.status(200).json({
        message: `Successfully removed ${deductAmount} coins from ${user.username}.`,
        user: {
          id: user._id,
          username: user.username,
          email: user.email,
          previousBalance,
          newBalance: user.balance,
          delta: -deductAmount,
        },
      });
    } catch (err) {
      console.error('Remove coins error:', err);
      return res.status(500).json({ error: 'Server error removing coins.' });
    }
  }
);

// ──────────────────────────────────────────────────────────────────────────────
// POST /api/admin/users/ban
// Ban a user by email
// Body: { email: string, reason?: string }
// ──────────────────────────────────────────────────────────────────────────────
router.post(
  '/users/ban',
  requireAdmin,
  [
    body('email').isEmail().normalizeEmail().withMessage('Valid email required'),
    body('reason').optional().trim().isLength({ max: 300 }),
  ],
  async (req, res) => {
    const validationError = handleValidationErrors(req, res);
    if (validationError !== null) return;

    try {
      const { email, reason = 'Banned by admin' } = req.body;

      // Admins cannot ban other admins or themselves
      const user = await User.findOne({ email });
      if (!user) {
        return res.status(404).json({ error: `No user found with email: ${email}` });
      }
      if (user.role === 'admin') {
        return res.status(403).json({ error: 'Admin accounts cannot be banned.' });
      }
      if (user._id.toString() === req.user.id) {
        return res.status(403).json({ error: 'You cannot ban your own account.' });
      }
      if (user.isBanned) {
        return res.status(400).json({ error: `User ${user.username} is already banned.` });
      }

      user.isBanned = true;
      user.banReason = reason;
      await user.save();

      logAdminAction(req.user.username, 'BAN_USER', `${email} | Reason: ${reason}`);

      return res.status(200).json({
        message: `User ${user.username} has been banned.`,
        user: {
          id: user._id,
          username: user.username,
          email: user.email,
          isBanned: true,
          banReason: user.banReason,
        },
      });
    } catch (err) {
      console.error('Ban user error:', err);
      return res.status(500).json({ error: 'Server error banning user.' });
    }
  }
);

// ──────────────────────────────────────────────────────────────────────────────
// POST /api/admin/users/unban
// Unban a user by email
// Body: { email: string }
// ──────────────────────────────────────────────────────────────────────────────
router.post(
  '/users/unban',
  requireAdmin,
  [body('email').isEmail().normalizeEmail().withMessage('Valid email required')],
  async (req, res) => {
    const validationError = handleValidationErrors(req, res);
    if (validationError !== null) return;

    try {
      const { email } = req.body;

      const user = await User.findOne({ email });
      if (!user) {
        return res.status(404).json({ error: `No user found with email: ${email}` });
      }
      if (!user.isBanned) {
        return res.status(400).json({ error: `User ${user.username} is not banned.` });
      }

      user.isBanned = false;
      user.banReason = null;
      await user.save();

      logAdminAction(req.user.username, 'UNBAN_USER', email);

      return res.status(200).json({
        message: `User ${user.username} has been unbanned.`,
        user: {
          id: user._id,
          username: user.username,
          email: user.email,
          isBanned: false,
        },
      });
    } catch (err) {
      console.error('Unban error:', err);
      return res.status(500).json({ error: 'Server error unbanning user.' });
    }
  }
);

// ──────────────────────────────────────────────────────────────────────────────
// DELETE /api/admin/users/:id
// Permanently delete a user account (use with extreme caution)
// ──────────────────────────────────────────────────────────────────────────────
router.delete(
  '/users/:id',
  requireAdmin,
  [param('id').isMongoId().withMessage('Invalid user ID')],
  async (req, res) => {
    const validationError = handleValidationErrors(req, res);
    if (validationError !== null) return;

    try {
      const { id } = req.params;

      if (id === req.user.id) {
        return res.status(403).json({ error: 'You cannot delete your own admin account.' });
      }

      const user = await User.findById(id);
      if (!user) return res.status(404).json({ error: 'User not found.' });
      if (user.role === 'admin') {
        return res.status(403).json({ error: 'Admin accounts cannot be deleted via this route.' });
      }

      await User.findByIdAndDelete(id);
      logAdminAction(req.user.username, 'DELETE_USER', `${user.email} (${id})`);

      return res.status(200).json({
        message: `User ${user.username} permanently deleted.`,
      });
    } catch (err) {
      console.error('Delete user error:', err);
      return res.status(500).json({ error: 'Server error deleting user.' });
    }
  }
);

// ──────────────────────────────────────────────────────────────────────────────
// POST /api/admin/users/promote
// Promote a user to admin role
// Body: { email: string }
// ──────────────────────────────────────────────────────────────────────────────
router.post(
  '/users/promote',
  requireAdmin,
  [body('email').isEmail().normalizeEmail().withMessage('Valid email required')],
  async (req, res) => {
    const validationError = handleValidationErrors(req, res);
    if (validationError !== null) return;

    try {
      const { email } = req.body;
      const user = await User.findOne({ email });
      if (!user) return res.status(404).json({ error: `No user found with email: ${email}` });
      if (user.role === 'admin') {
        return res.status(400).json({ error: 'User is already an admin.' });
      }
      if (user.isBanned) {
        return res.status(400).json({ error: 'Cannot promote a banned user.' });
      }

      user.role = 'admin';
      await user.save();

      logAdminAction(req.user.username, 'PROMOTE_TO_ADMIN', email);

      return res.status(200).json({
        message: `${user.username} promoted to admin.`,
        user: { id: user._id, username: user.username, email: user.email, role: user.role },
      });
    } catch (err) {
      console.error('Promote error:', err);
      return res.status(500).json({ error: 'Server error promoting user.' });
    }
  }
);

module.exports = router;