require('dotenv').config();
const express = require('express');
const cors = require('cors');
const { Pool } = require('pg');
const multer = require('multer');
const path = require('path');
const fs = require('fs');
const bcrypt = require('bcrypt');

const app = express();
const PORT = 5000;

// --- 1. MIDDLEWARE ---
app.use(cors());
app.use(express.json());

// --- 2. DIRECTORIES & FILE SERVING ---
const uploadDir = path.join(__dirname, 'uploads');
const trashDir = path.join(__dirname, 'trash');

[uploadDir, trashDir].forEach(dir => {
    if (!fs.existsSync(dir)) fs.mkdirSync(dir);
});

app.use('/uploads', express.static(uploadDir));




app.post('/api/auth/signup', async (req, res) => {
    const { name, email, password } = req.body;

    // Basic validation
    if (!name || !email || !password) {
        return res.status(400).json({ message: "Please fill all fields" });
    }

    try {
        // 1. Check if user already exists
        const userExists = await pool.query('SELECT * FROM users WHERE email = $1', [email]);
        if (userExists.rows.length > 0) {
            return res.status(400).json({ message: "Email already registered" });
        }

        // 2. Hash the password (Salt rounds = 10)
        const salt = await bcrypt.genSalt(10);
        const hashedPassword = await bcrypt.hash(password, salt);

        // 3. Save to database
        const newUser = await pool.query(
            'INSERT INTO users (name, email, password) VALUES ($1, $2, $3) RETURNING id, name, email',
            [name, email, hashedPassword]
        );

        res.status(201).json({
            success: true,
            message: "User registered successfully",
            user: newUser.rows[0]
        });

    } catch (err) {
        console.error(err.message);
        res.status(500).send("Server error during registration");
    }
});

// POST: User Login (To test the signup)
app.post('/api/auth/login', async (req, res) => {
    const { email, password } = req.body;

    try {
        const result = await pool.query('SELECT * FROM users WHERE email = $1', [email]);
        
        if (result.rows.length === 0) {
            return res.status(400).json({ message: "Invalid Credentials" });
        }

        const user = result.rows[0];

        // Compare entered password with hashed password in DB
        const isMatch = await bcrypt.compare(password, user.password);
        if (!isMatch) {
            return res.status(400).json({ message: "Invalid Credentials" });
        }

        res.json({
            success: true,
            user: { id: user.id, name: user.name, email: user.email }
        });

    } catch (err) {
        res.status(500).send("Server error");
    }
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
            else console.log("Moved to trash:", fileName);
        });
    }
};

// --- 3. CONFIGURE IMAGE UPLOAD ---
const storage = multer.diskStorage({
    destination: (req, file, cb) => cb(null, 'uploads/'),
    filename: (req, file, cb) => cb(null, file.fieldname + '-' + Date.now() + path.extname(file.originalname))
});
const upload = multer({ storage: storage });

// --- 4. DATABASE CONNECTION ---
const pool = new Pool({
    connectionString: process.env.DATABASE_URL,
    ssl: { rejectUnauthorized: false }
});

// ==========================================
//             DASHBOARD STATS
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

// ==========================================
//             PRODUCT ROUTES
// ==========================================

// GET: Fetch Active Products (List)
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
        
        const totalItems = parseInt(countResult.rows[0].count);
        res.json({
            products: productsResult.rows,
            currentPage: page,
            totalPages: Math.ceil(totalItems / limit),
            totalItems: totalItems
        });
    } catch (err) {
        res.status(500).send("Server Error: " + err.message);
    }
});

// GET: Fetch Single Product by ID (This was missing!)
app.get('/api/products/:id', async (req, res) => {
    const { id } = req.params;
    try {
        const result = await pool.query('SELECT * FROM products WHERE id = $1 AND deleted_at IS NULL', [id]);
        if (result.rows.length === 0) return res.status(404).json({ message: "Product not found" });
        res.json(result.rows[0]);
    } catch (err) {
        res.status(500).send("Server Error");
    }
});

// PUT: Update a Product
app.put('/api/products/:id', upload.single('image'), async (req, res) => {
    const { id } = req.params;
    const { name, description, price, salePrice, stock, category, existingImage } = req.body;
    let imageUrl = existingImage;

    if (req.file) {
        imageUrl = `http://localhost:5000/uploads/${req.file.filename}`;
        if (existingImage) moveToTrash(existingImage);
    }

    const cleanSalePrice = (salePrice === '' || salePrice === 'null') ? null : salePrice;

    try {
        const result = await pool.query(
            `UPDATE products SET name=$1, description=$2, price=$3, sale_price=$4, stock=$5, category=$6, image=$7 WHERE id=$8 RETURNING *`,
            [name, description, price, cleanSalePrice, stock, category, imageUrl, id] 
        );
        res.json({ success: true, product: result.rows[0] });
    } catch (err) {
        res.status(500).json({ success: false });
    }
});

// DELETE (SOFT): Move to Trash
app.delete('/api/products/:id', async (req, res) => {
    try {
        await pool.query('UPDATE products SET deleted_at = NOW() WHERE id = $1', [req.params.id]);
        res.json({ success: true, message: "Product moved to trash" });
    } catch (err) {
        res.status(500).json({ success: false });
    }
});

// POST: Upload Product
app.post('/api/products', upload.single('image'), async (req, res) => {
    const { name, description, price, salePrice, stock, category } = req.body;
    const imageUrl = req.file ? `http://localhost:5000/uploads/${req.file.filename}` : null;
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

// ==========================================
//             TRASH ROUTES
// ==========================================

// GET: List Soft-Deleted Products (DB)
app.get('/api/admin/trash/products', async (req, res) => {
    try {
        const result = await pool.query('SELECT * FROM products WHERE deleted_at IS NOT NULL ORDER BY deleted_at DESC');
        res.json(result.rows);
    } catch (err) {
        res.status(500).json(err.message);
    }
});

// POST: Restore Product
app.post('/api/admin/restore/:id', async (req, res) => {
    try {
        await pool.query('UPDATE products SET deleted_at = NULL WHERE id = $1', [req.params.id]);
        res.json({ success: true });
    } catch (err) {
        res.status(500).json({ success: false });
    }
});

// DELETE (PERMANENT): Hard Delete
app.delete('/api/admin/permanent-delete/:id', async (req, res) => {
    try {
        const product = await pool.query('SELECT image FROM products WHERE id = $1', [req.params.id]);
        if (product.rows.length > 0 && product.rows[0].image) moveToTrash(product.rows[0].image);
        await pool.query('DELETE FROM products WHERE id = $1', [req.params.id]);
        res.json({ success: true });
    } catch (err) {
        res.status(500).json({ success: false });
    }
});

// DELETE: Manual Empty Trash (Disk)
app.delete('/api/admin/empty-trash', (req, res) => {
    fs.readdir(trashDir, (err, files) => {
        if (err) return res.status(500).send("Error");
        files.forEach(file => fs.unlink(path.join(trashDir, file), () => {}));
        res.json({ success: true });
    });
});

// GET: List Trash Files (Disk)
app.get('/api/admin/trash', (req, res) => {
    fs.readdir(trashDir, (err, files) => {
        if (err) return res.status(500).json({ error: "Error" });
        const fileDetails = files.map(file => {
            const stats = fs.statSync(path.join(trashDir, file));
            return { name: file, trashedAt: stats.mtime };
        });
        res.json(fileDetails);
    });
});

// DELETE: Single Trash File (Disk)
app.delete('/api/admin/trash/:filename', (req, res) => {
    const filePath = path.join(trashDir, req.params.filename);
    if (fs.existsSync(filePath)) {
        fs.unlinkSync(filePath);
        res.json({ success: true });
    } else {
        res.status(404).json({ error: "File not found" });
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

app.put('/api/orders/:id', async (req, res) => {
    const { status } = req.body;
    try {
        await pool.query('UPDATE orders SET status = $1 WHERE id = $2', [status, req.params.id]);
        res.json({ success: true });
    } catch (err) {
        res.status(500).send("Server Error");
    }
});

// --- TRASH AUTO-CLEANER ---
const SEVEN_DAYS = 7 * 24 * 60 * 60 * 1000;
setInterval(() => {
    fs.readdir(trashDir, (err, files) => {
        if (err) return;
        const now = Date.now();
        files.forEach(file => {
            const filePath = path.join(trashDir, file);
            fs.stat(filePath, (err, stats) => {
                if (!err && (now - stats.mtimeMs > SEVEN_DAYS)) {
                    fs.unlink(filePath, () => console.log(`Auto-deleted: ${file}`));
                }
            });
        });
    });
}, 24 * 60 * 60 * 1000);

app.listen(PORT, () => console.log(`🚀 Server on http://localhost:${PORT}`));
