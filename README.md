# CodeSync 🚀

**Automatically synchronize accepted LeetCode solutions to your personal GitHub repository.**

\<div align="center">   \<img src="icons/icon.svg" width="84" height="84" alt="CodeSync Logo" />   \<p>     \<img src="[https://img.shields.io/badge/Chrome%20Extension-Manifest%20V3-3B82F6?style=for-the-badge&logo=googlechrome&logoColor=white](https://img.shields.io/badge/Chrome%20Extension-Manifest%20V3-3B82F6?style=for-the-badge\&logo=googlechrome\&logoColor=white)" alt="Manifest V3" />     \<img src="[https://img.shields.io/badge/JavaScript-ES%20Modules-8B5CF6?style=for-the-badge&logo=javascript](https://img.shields.io/badge/JavaScript-ES%20Modules-8B5CF6?style=for-the-badge\&logo=javascript)" alt="JavaScript" />     \<img src="[https://img.shields.io/badge/GitHub-REST%20API-181717?style=for-the-badge&logo=github](https://img.shields.io/badge/GitHub-REST%20API-181717?style=for-the-badge\&logo=github)" alt="GitHub API" />   \</p> \</div>

---

## Overview

CodeSync is a lightweight, privacy-conscious Manifest V3 Chrome Extension built for developers who want to maintain a GitHub archive of their solved LeetCode problems.

It separates LeetCode DOM observation from GitHub REST API operations and provides a solution review workflow before uploading code.

## ✨ Key Features

- **Accepted Submission Detection** – Detects accepted submissions on LeetCode.
- **GitHub Integration** – Uploads solutions directly to your configured repository.
- **Code Confirmation** – Allows you to review or paste your complete solution before syncing.
- **Structured Repository Layout** – Organizes solutions by problem number and slug.
- **Duplicate Detection** – Helps avoid uploading unchanged solutions.
- **Overwrite Protection** – Requests confirmation before replacing existing solutions.
- **Historical Synchronization** – Supports reviewing historical submissions and importing local solution files.
- **Dashboard & Sync History** – Displays synchronization activity and upload results.
- **Error Handling** – Provides feedback for failed uploads and supports retries.

## 🛠️ Tech Stack

- JavaScript (ES Modules)
- HTML5
- CSS3
- Chrome Extensions API (Manifest V3)
- GitHub REST API
- Chrome Storage API

## 📂 Project Structure

```text
CodeSync/
├── manifest.json
├── background.js
├── content.js
├── github.js
├── storage.js
├── utils.js
├── popup.html
├── popup.css
├── popup.js
├── options.html
├── options.css
├── options.js
├── icons/
├── tests/
│   └── codesync.test.mjs
├── README.md
└── .gitignore
```

## ⚙️ Installation

### 1. Clone the repository

```bash
git clone https://github.com/Radhika-lokesh05/CodeSync.git
```

### 2. Open the project

```bash
cd CodeSync
```

### 3. Load the extension in Chrome

1. Open Google Chrome.
2. Navigate to `chrome://extensions/`.
3. Enable **Developer mode**.
4. Click **Load unpacked**.
5. Select the CodeSync folder containing `manifest.json`.
6. Pin CodeSync to your Chrome toolbar.

## 🔑 GitHub Token Configuration

1. Open GitHub Settings.
2. Navigate to Developer settings → Personal access tokens → Fine-grained tokens.
3. Generate a new token with a limited expiration.
4. Under Repository access, select only your solutions repository.
5. Set the following repository permissions:
   - Contents: Read and write
   - Metadata: Read-only
6. Copy the generated token.
7. Open CodeSync settings and enter the token.
8. Select your repository and target branch.
9. Validate and save the configuration.

**Security:** Never share your GitHub token or commit it to this repository. Tokens stored in `chrome.storage.local` are not encrypted secrets.

## 🚀 How to Use

1. Install CodeSync in Chrome.
2. Configure your GitHub repository.
3. Open LeetCode.
4. Solve and submit a problem yourself.
5. Wait for the Accepted result.
6. Review the solution captured by CodeSync.
7. Confirm or paste the complete code if necessary.
8. Click Sync to GitHub.
9. Verify the uploaded solution in your repository.

## 📁 Example Output Structure

```text
LeetCode-Solutions/
└── solutions/
    ├── two-sum.py
    ├── longest-substring.py
    └── reverse-string.java
```

The actual structure depends on your configured repository and folder preferences.

## 🧪 Running Tests

Requires Node.js 18 or later.

```bash
node --test tests/codesync.test.mjs
```

## 🔒 Security & Limitations

- Uses GitHub Fine-grained Personal Access Tokens.
- Restricts repository access to the configured repository.
- Does not require your GitHub password.
- Does not intentionally access private LeetCode APIs or session cookies.
- Tokens stored in browser-local storage are not encrypted.
- Virtualized LeetCode editor content may require manual confirmation to ensure the complete solution is captured.
- LeetCode frontend changes may require updates to DOM selectors.

## 📸 Screenshots

Screenshots of the dashboard, GitHub configuration, accepted submission detection, and successful synchronization can be added here.

## 🔮 Future Improvements

- More reliable full-code capture.
- Improved duplicate detection.
- Enhanced synchronization history.
- Better upload retry handling.
- Additional programming language testing.
- Chrome Web Store publication.

## 🤝 Contributing

Suggestions, bug reports, and contributions are welcome. Feel free to open an issue or submit a pull request.

## 📄 License

No license has been selected yet. All rights are reserved unless a license is added to this repository.

---

**Built with ❤️ to make LeetCode solution management easier.**
