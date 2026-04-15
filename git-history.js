const simpleGit = require('simple-git');
const fs = require('fs');
const path = require('path');

class GitHistory {
    constructor(nodeId) {
        this.nodeId = nodeId.trim();
        this.repoPath = path.resolve(__dirname, 'history', this.nodeId);
        if (!fs.existsSync(this.repoPath)) {
            fs.mkdirSync(this.repoPath, { recursive: true });
        }
        this.git = simpleGit(this.repoPath);
        this.baseHistoryPath = path.resolve(__dirname, 'history');
        this.defaultBranch = 'main'; // Will be detected dynamically
    }

    async init() {
        try {
            if (!fs.existsSync(path.join(this.repoPath, '.git'))) {
                await this.git.init();
                await this.git.addConfig('user.name', this.nodeId);
                await this.git.addConfig('user.email', `${this.nodeId}@crdt.local`);

                // Create initial commit
                fs.writeFileSync(path.join(this.repoPath, 'state.json'), '{}');
                await this.git.add('state.json');
                await this.git.commit('Initial commit');
                console.log(`Git repo initialized for ${this.nodeId}`);
            }

            // Detect default branch name (main vs master)
            try {
                const branchSummary = await this.git.branchLocal();
                if (branchSummary.current) {
                    this.defaultBranch = branchSummary.current;
                }
            } catch (e) {
                // Fallback to 'main'
            }

        } catch (e) {
            console.error(`Git init error for ${this.nodeId}:`, e.message);
        }
    }

    async commitState(state, message = 'Update state') {
        try {
            const statePath = path.join(this.repoPath, 'state.json');
            fs.writeFileSync(statePath, JSON.stringify(state, null, 2));
            await this.git.add('state.json');

            // Check if there are any changes to commit
            const status = await this.git.status();
            if (status.modified.length > 0 || status.staged.length > 0 || status.created.length > 0) {
                await this.git.commit(message);
            }
        } catch (e) {
            console.error(`Git commit error for ${this.nodeId}:`, e.message);
        }
    }

    async recordMerge(remoteNodeId, state) {
        try {
            const remotePath = path.resolve(this.baseHistoryPath, remoteNodeId);

            // Check if remote repo exists locally
            if (!fs.existsSync(remotePath) || !fs.existsSync(path.join(remotePath, '.git'))) {
                console.warn(`Remote repo ${remoteNodeId} not found locally. Doing normal commit.`);
                return await this.commitState(state, `Merge from ${remoteNodeId}`);
            }

            // Add remote if not already added
            const remotes = await this.git.getRemotes();
            if (!remotes.find(r => r.name === remoteNodeId)) {
                await this.git.addRemote(remoteNodeId, remotePath);
            }

            // Fetch from remote
            await this.git.fetch(remoteNodeId);

            // Merge with "ours" strategy — creates merge commit in history
            // but keeps our working directory (we overwrite with CRDT-merged result)
            try {
                const remoteBranch = `${remoteNodeId}/${this.defaultBranch}`;
                await this.git.merge([remoteBranch, '--strategy=ours', '--no-commit', '--allow-unrelated-histories']);
            } catch (e) {
                // If merge fails, continue with manual commit
                console.warn(`Git merge command note: ${e.message}`);
            }

            // Write the actual merged CRDT state
            const statePath = path.join(this.repoPath, 'state.json');
            fs.writeFileSync(statePath, JSON.stringify(state, null, 2));

            await this.git.add('state.json');
            await this.git.commit(`Merged state from ${remoteNodeId}`);

        } catch (e) {
            console.error(`Git record merge error for ${this.nodeId}:`, e.message);
            // Fallback to simple commit
            await this.commitState(state, `Merge from ${remoteNodeId} (fallback)`);
        }
    }
}

module.exports = GitHistory;
