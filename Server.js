
const express = require("express");
const fs = require("fs");
const path = require("path");

const app = express();
const PORT = process.env.PORT || 3000;
const ROOT = __dirname;

app.use(express.json({ limit: "10mb" }));
app.use(express.urlencoded({ extended: true }));

// Recursively discover every file in the project
function findFiles(directory, results = []) {
    const entries = fs.readdirSync(directory, {
        withFileTypes: true
    });

    for (const entry of entries) {
        const fullPath = path.join(directory, entry.name);

        // Skip dependency and Git folders
        if (
            entry.isDirectory() &&
            ["node_modules", ".git"].includes(entry.name)
        ) {
            continue;
        }

        if (entry.isDirectory()) {
            findFiles(fullPath, results);
        } else {
            results.push(path.relative(ROOT, fullPath));
        }
    }

    return results;
}

// Discover files
app.get("/api/files", (req, res) => {
    res.json({
        files: findFiles(ROOT)
    });
});

// Serve files from every directory
app.use(express.static(ROOT));

// Serve nested files using their relative paths
app.get("*path", (req, res, next) => {
    const requestedPath = path.resolve(ROOT, "." + req.path);

    // Prevent accessing files outside the project
    if (!requestedPath.startsWith(ROOT + path.sep)) {
        return res.status(403).send("Forbidden");
    }

    if (fs.existsSync(requestedPath) &&
        fs.statSync(requestedPath).isFile()) {
        return res.sendFile(requestedPath);
    }

    next();
});

// Homepage
app.get("/", (req, res) => {
    const index = path.join(ROOT, "index.html");

    if (fs.existsSync(index)) {
        return res.sendFile(index);
    }

    res.status(404).send("index.html not found");
});

// Status
app.get("/api/status", (req, res) => {
    res.json({
        online: true,
        filesFound: findFiles(ROOT).length,
        message: "Server is running"
    });
});

// 404
app.use((req, res) => {
    res.status(404).send("404 - File not found");
});

app.listen(PORT, "0.0.0.0", () => {
    console.log("Server running on port " + PORT);
    console.log("Files discovered: " + findFiles(ROOT).length);
});
