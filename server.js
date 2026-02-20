require('dotenv').config();
const express = require('express');
const cors = require('cors');
const { Pool } = require('pg');
const multer = require('multer');
const path = require('path');
const fs = require('fs');
const bcrypt = require('bcrypt');
const jwt = require('jsonwebtoken');

const app = express();
const PORT = process.env.PORT || 5000;
const JWT_SECRET = process.env.JWT_SECRET || 'your_super_secret_key';

// --- 1. MIDDLEWARE ---
app.use(cors());
app.use(express.json());

// --- 2. DIRECTORIES ---
const uploadDir = path.join(__dirname, 'uploads');
const trashDir = path.join(__dirname, 'trash');
[uploadDir, trashDir].forEach(dir => {
    if (!fs.existsSync(dir)) fs.mkdirSync(dir);
});
app.use('/uploads', express.static(uploadDir));

// --- 3. DATABASE ---
const pool = new Pool({
    connectionString: process.env.DATABASE_URL,
    ssl: { rejectUnauthorized: false }
});

// HELPER: Move file to trash
const moveToTrash = (imageUrl) => {
    if (!imageUrl || !imageUrl.includes('/uploads/')) return;
    const fileName = imageUrl.split('/').pop();
    const oldPath = path.join(uploadDir, fileName);
    const trashPath = path.join(trashDir, `${Date.now()}-${fileName}`);
    if (fs.existsSync(oldPath)) {
        fs.rename(oldPath, trashPath, (err) => {
            if (err) console.error("Trash Error:", err);
        });
    }
};

// --- 4. MULTER STORAGE ---
const storage = multer.diskStorage({
    destination: (req, file, cb) => cb(null, 'uploads/'),
    filename: (req, file, cb) => cb(null, file.fieldname + '-' + Date.now() + path.extname(file.originalname))
});
const upload = multer({ storage: storage });

// ==========================================
//             AUTH ROUTES
// ==========================================

// POST: SIGNUP
app.post('/api/auth/signup', async (req, res) => {
    const { name, email, password } = req.body;
    try {
        const userExists = await pool.query('SELECT * FROM users WHERE email = $1', [email]);
        if (userExists.rows.length > 0) return res.status(400).json({ message: "Email already taken" });

        const hashedPassword = await bcrypt.hash(password, 10);
        const result = await pool.query(
            'INSERT INTO users (name, email, password, role) VALUES ($1, $2, $3, $4) RETURNING id, name, email, role',
            [name, email, hashedPassword, 'user'] // Default role is 'user'
        );

        const user = result.rows[0];
        const token = jwt.sign({ id: user.id, role: user.role }, JWT_SECRET, { expiresIn: '7d' });

        res.status(201).json({ token, user });
    } catch (err) {
        res.status(500).json({ message: "Server error" });
    }
});

// POST: SIGNIN (Matches your frontend fetch path)
app.post('/api/auth/signin', async (req, res) => {
    const { email, password } = req.body;
    try {
        const result = await pool.query('SELECT * FROM users WHERE email = $1', [email]);
        if (result.rows.length === 0) return res.status(400).json({ message: "Invalid email or password" });

        const user = result.rows[0];
        const isMatch = await bcrypt.compare(password, user.password);
        if (!isMatch) return res.status(400).json({ message: "Invalid email or password" });

        const token = jwt.sign({ id: user.id, role: user.role }, JWT_SECRET, { expiresIn: '7d' });

        res.json({
            token,
            user: { id: user.id, name: user.name, email: user.email, role: user.role }
        });
    } catch (err) {
        res.status(500).json({ message: "Server error" });
    }
});

// ==========================================
//             PRODUCT ROUTES
// ==========================================

app.get('/api/products', async (req, res) => {
    const page = parseInt(req.query.page) || 1;
    const limit = parseInt(req.query.limit) || 12;
    const offset = (page - 1) * limit;
    const category = req.query.category || 'All';
    const search = req.query.search || '';

    try {
        let conditions = ['deleted_at IS NULL'];
        let params = [];
        if (category !== 'All') {
            params.push(category);
            conditions.push(`category = $${params.length}`);
        }
        if (search) {
            params.push(`%${search}%`);
            conditions.push(`(name ILIKE $${params.length} OR description ILIKE $${params.length})`);
        }
        const whereClause = ' WHERE ' + conditions.join(' AND ');
        const queryText = `SELECT * FROM products ${whereClause} ORDER BY id DESC LIMIT $${params.length + 1} OFFSET $${params.length + 2}`;
        const countQueryText = `SELECT COUNT(*) FROM products ${whereClause}`;

        const productsResult = await pool.query(queryText, [...params, limit, offset]);
        const countResult = await pool.query(countQueryText, params);
        
        res.json({
            products: productsResult.rows,
            currentPage: page,
            totalPages: Math.ceil(parseInt(countResult.rows[0].count) / limit),
            totalItems: parseInt(countResult.rows[0].count)
        });
    } catch (err) {
        res.status(500).send(err.message);
    }
});

app.get('/api/products/:id', async (req, res) => {
    try {
        const result = await pool.query('SELECT * FROM products WHERE id = $1 AND deleted_at IS NULL', [req.params.id]);
        if (result.rows.length === 0) return res.status(404).json({ message: "Not found" });
        res.json(result.rows[0]);
    } catch (err) {
        res.status(500).send("Server Error");
    }
});

app.post('/api/products', upload.single('image'), async (req, res) => {
    const { name, description, price, salePrice, stock, category } = req.body;
    const imageUrl = req.file ? `https://streetfits-api.onrender.com/uploads/${req.file.filename}` : null;
    try {
        const result = await pool.query(
            `INSERT INTO products (name, description, price, sale_price, stock, category, image) VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING *`,
            [name, description, price, salePrice, stock, category, imageUrl]
        );
        res.status(201).json(result.rows[0]);
    } catch (err) {
        res.status(500).send("Error saving product");
    }
});

app.put('/api/products/:id', upload.single('image'), async (req, res) => {
    const { id } = req.params;
    const { name, description, price, salePrice, stock, category, existingImage } = req.body;
    let imageUrl = existingImage;

    if (req.file) {
        imageUrl = `https://streetfits-api.onrender.com/uploads/${req.file.filename}`;
        if (existingImage) moveToTrash(existingImage);
    }

    try {
        const result = await pool.query(
            `UPDATE products SET name=$1, description=$2, price=$3, sale_price=$4, stock=$5, category=$6, image=$7 WHERE id=$8 RETURNING *`,
            [name, description, price, salePrice === 'null' ? null : salePrice, stock, category, imageUrl, id] 
        );
        res.json({ success: true, product: result.rows[0] });
    } catch (err) {
        res.status(500).json({ success: false });
    }
});

app.delete('/api/products/:id', async (req, res) => {
    try {
        await pool.query('UPDATE products SET deleted_at = NOW() WHERE id = $1', [req.params.id]);
        res.json({ success: true });
    } catch (err) {
        res.status(500).json({ success: false });
    }
});

// ==========================================
//             ORDER ROUTES
// ==========================================

app.post('/api/orders', async (req, res) => {
    const { name, phone, address, city, total, items } = req.body;
    try {
        const result = await pool.query(
            `INSERT INTO orders (customer_name, phone, address, city, total_amount, items) VALUES ($1, $2, $3, $4, $5, $6) RETURNING *`,
            [name, phone, address, city, total, JSON.stringify(items)]
        );
        res.status(201).json({ success: true, orderId: result.rows[0].id });
    } catch (err) {
        res.status(500).json({ success: false });
    }
});

app.get('/api/orders', async (req, res) => {
    try {
        const result = await pool.query('SELECT * FROM orders ORDER BY created_at DESC');
        res.json(result.rows);
    } catch (err) {
        res.status(500).send("Server Error");
    }
});

// ==========================================
//             DASHBOARD & TRASH
// ==========================================

app.get('/api/admin/stats', async (req, res) => {
    try {
        const productCount = await pool.query('SELECT COUNT(*) FROM products WHERE deleted_at IS NULL');
        const orderStats = await pool.query('SELECT COUNT(*) as total_orders, SUM(total_amount) as total_revenue FROM orders');
        const stockStats = await pool.query('SELECT COUNT(*) FROM products WHERE stock = false AND deleted_at IS NULL');

        res.json({
            totalProducts: parseInt(productCount.rows[0].count),
            totalOrders: parseInt(orderStats.rows[0].total_orders),
            totalRevenue: parseInt(orderStats.rows[0].total_revenue || 0),
            outOfStock: parseInt(stockStats.rows[0].count)
        });
    } catch (err) {
        res.status(500).send(err.message);
    }
});

app.get('/api/admin/trash/products', async (req, res) => {
    try {
        const result = await pool.query('SELECT * FROM products WHERE deleted_at IS NOT NULL ORDER BY deleted_at DESC');
        res.json(result.rows);
    } catch (err) {
        res.status(500).json(err.message);
    }
});

// --- AUTO-CLEANER ---
setInterval(() => {
    fs.readdir(trashDir, (err, files) => {
        if (err) return;
        const now = Date.now();
        files.forEach(file => {
            const filePath = path.join(trashDir, file);
            fs.stat(filePath, (err, stats) => {
                if (!err && (now - stats.mtimeMs > 7 * 24 * 60 * 60 * 1000)) {
                    fs.unlink(filePath, () => {});
                }
            });
        });
    });
}, 24 * 60 * 60 * 1000);

app.listen(PORT, () => console.log(`🚀 Server running on port ${PORT}`));
