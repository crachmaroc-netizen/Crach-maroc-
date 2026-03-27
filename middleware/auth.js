const jwt = require('jsonwebtoken');

const verifyToken = (req, res, next) => {
    const token = req.header('Authorization');
    if (!token) return res.status(401).json({ error: 'Access denied' });

    try {
        const verified = jwt.verify(token, process.env.JWT_SECRET || 'secret_key');
        req.user = verified;
        next();
    } catch (err) {
        res.status(400).json({ error: 'Invalid token' });
    }
};

const generateToken = (user) => {
    return jwt.sign({ id: user._id }, process.env.JWT_SECRET || 'secret_key', {
        expiresIn: '24h'
    });
};

module.exports = { verifyToken, generateToken };
