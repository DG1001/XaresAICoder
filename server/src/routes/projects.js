const express = require('express');
const workspaceService = require('../services/workspace');
const runtime = require('../services/runtime');
const proxyLogs = require('../services/proxyLogs');
const aliasesService = require('../services/aliasesService');
const usersService = require('../services/users');
const access = require('../services/access');

const router = express.Router();

function aliasErrorStatus(code) {
  switch (code) {
    case 'NOT_FOUND': return 404;
    case 'CONFLICT': return 409;
    case 'RESERVED': return 422;
    case 'INVALID': return 400;
    case 'NGINX_VALIDATION':
    case 'NGINX_RELOAD':
      return 502;
    default: return 500;
  }
}

// The workspace password for protected workspaces is sent in the
// X-Workspace-Password header, percent-encoded (encodeURIComponent) so that
// non-ASCII passwords survive header encoding. Plain ASCII passwords without
// '%' can be sent as is.
function readWorkspacePasswordHeader(req) {
  const raw = req.get('X-Workspace-Password');
  if (!raw) return null;
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
}

// Guards routes that expose workspace content or create new access paths
// (clone, aliases, logs, captured conversations). Unprotected workspaces pass.
async function requireWorkspacePassword(req, res, next) {
  try {
    await workspaceService.verifyWorkspacePassword(req.params.projectId, readWorkspacePasswordHeader(req));
    next();
  } catch (error) {
    if (error.message === 'Project not found') {
      return res.status(404).json({ error: 'Project not found', message: error.message });
    }
    if (error.message === 'Invalid password for protected workspace') {
      return res.status(401).json({ error: 'Unauthorized', message: error.message });
    }
    console.error('Workspace password check error:', error);
    res.status(500).json({ error: 'Internal server error', message: 'Password check failed' });
  }
}

// Returns an error message for an invalid new password, or null if valid.
// Same rule as for group user passwords
const validateNewPassword = usersService.validatePassword;

function clampInt(value, fallback, min, max) {
  const n = parseInt(value, 10);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(Math.max(n, min), max);
}

// Create new project
router.post('/create', async (req, res) => {
  try {
    const { projectName, projectType, memoryLimit, cpuCores, shmSize, passwordProtected, password, createGitRepo, gitUrl, gitUsername, gitToken, group, proxyMode: rawProxyMode, useProxy, sudoEnabled } = req.body;

    if (sudoEnabled !== undefined && typeof sudoEnabled !== 'boolean') {
      return res.status(400).json({ error: 'Invalid request', message: 'sudoEnabled must be a boolean' });
    }

    // Determine proxyMode: support new proxyMode field, with backward compat for old useProxy boolean
    let proxyMode = rawProxyMode;
    if (proxyMode === undefined) {
      if (useProxy === true) {
        proxyMode = 'logging';
      } else if (useProxy === false) {
        proxyMode = 'none';
      }
      // If neither is provided, will default in service layer
    }
    
    if (!projectName) {
      return res.status(400).json({
        error: 'Missing required fields',
        message: 'projectName is required'
      });
    }

    // Validate Git URL if using git-clone type
    if (projectType === 'git-clone') {
      if (!gitUrl) {
        return res.status(400).json({
          error: 'Missing required fields',
          message: 'gitUrl is required when using git-clone project type'
        });
      }

      // Validate Git URL format (only HTTP/HTTPS)
      const urlPattern = /^https?:\/\/.+/i;
      if (!urlPattern.test(gitUrl)) {
        return res.status(400).json({
          error: 'Invalid Git URL',
          message: 'Only HTTP and HTTPS Git URLs are supported for security'
        });
      }
    }

    // Memory, CPU cores and /dev/shm within the configured limits
    let resources;
    try {
      resources = await workspaceService.resolveResources({ memoryLimit, cpuCores, shmSize });
    } catch (error) {
      return res.status(400).json({ error: 'Invalid resources', message: error.message });
    }

    // Validate password if protection is enabled
    if (passwordProtected) {
      const passwordError = validateNewPassword(password);
      if (passwordError) {
        return res.status(400).json({ error: 'Invalid password', message: passwordError });
      }
    }

    const project = await workspaceService.createProject(projectName, projectType || 'empty', {
      ...resources,
      passwordProtected: !!passwordProtected,
      password: passwordProtected ? password : null,
      createGitRepo: !!createGitRepo,
      gitUrl: gitUrl || null,
      gitUsername: gitUsername || null,
      gitToken: gitToken || null,
      group: group || null, // Will default to 'Uncategorized' in service
      proxyMode: proxyMode || 'none',
      sudoEnabled // undefined -> WORKSPACE_SUDO_ENABLED default
    });
    
    res.status(201).json({
      success: true,
      project
    });

  } catch (error) {
    console.error('Create project error:', error);
    res.status(400).json({
      error: 'Failed to create project',
      message: error.message
    });
  }
});

// Get all groups (must be before /:projectId route)
router.get('/groups', async (req, res) => {
  try {
    let groups = await workspaceService.getGroups();
    if (req.user && req.user.role === 'group') {
      groups = groups.filter(g => req.user.groups.includes(g.name));
    }

    res.json({
      success: true,
      groups
    });

  } catch (error) {
    console.error('Get groups error:', error);
    res.status(500).json({
      error: 'Failed to get groups',
      message: error.message
    });
  }
});

// Rename a group: all its projects and the group users assigned to it.
// Before the /:projectId routes, so "/groups/name" is not a project.
router.put('/groups/:name', async (req, res) => {
  try {
    const newName = await workspaceService.renameGroup(req.params.name, (req.body || {}).newName);
    await usersService.renameGroup(req.params.name, newName);
    res.json({ success: true, group: newName });
  } catch (error) {
    res.status(400).json({ error: 'Failed to rename group', message: error.message });
  }
});

// Delete a group: its projects move to "Uncategorized", users lose it
router.delete('/groups/:name', async (req, res) => {
  try {
    await workspaceService.renameGroup(req.params.name, 'Uncategorized');
    await usersService.removeGroup(req.params.name);
    res.json({ success: true });
  } catch (error) {
    res.status(400).json({ error: 'Failed to delete group', message: error.message });
  }
});

// Get project details
router.get('/:projectId', async (req, res) => {
  try {
    const { projectId } = req.params;
    const project = await workspaceService.getProject(projectId);
    
    res.json({
      success: true,
      project
    });

  } catch (error) {
    console.error('Get project error:', error);
    const statusCode = error.message === 'Project not found' ? 404 : 500;
    res.status(statusCode).json({
      error: 'Failed to get project',
      message: error.message
    });
  }
});

// Delete project
router.delete('/:projectId', async (req, res) => {
  try {
    const { projectId } = req.params;
    const password = (req.body && req.body.password) || readWorkspacePasswordHeader(req);
    const result = await workspaceService.deleteProject(projectId, password);
    
    res.json({
      success: true,
      message: 'Project deleted successfully'
    });

  } catch (error) {
    console.error('Delete project error:', error);
    let statusCode = 500;
    if (error.message === 'Project not found') statusCode = 404;
    if (error.message === 'Invalid password for protected workspace') statusCode = 401;
    if (error.message === 'Workspace is being rebuilt') statusCode = 409;
    
    res.status(statusCode).json({
      error: 'Failed to delete project',
      message: error.message
    });
  }
});

// List all projects
router.get('/', async (req, res) => {
  try {
    const projects = access.visibleProjects(req.user, await workspaceService.listProjects());

    res.json({
      success: true,
      projects,
      count: projects.length
    });

  } catch (error) {
    console.error('List projects error:', error);
    res.status(500).json({
      error: 'Failed to list projects',
      message: error.message
    });
  }
});

// Start project
router.post('/:projectId/start', async (req, res) => {
  try {
    const { projectId } = req.params;
    const password = (req.body && req.body.password) || readWorkspacePasswordHeader(req);
    const result = await workspaceService.startProject(projectId, password);
    
    res.json(result);

  } catch (error) {
    console.error('Start project error:', error);
    let statusCode = 500;
    if (error.message === 'Project not found') statusCode = 404;
    if (error.message === 'Invalid password for protected workspace') statusCode = 401;
    if (error.message === 'Workspace is still stopping' || error.message === 'Workspace is being rebuilt') statusCode = 409;
    
    res.status(statusCode).json({
      error: 'Failed to start project',
      message: error.message
    });
  }
});

// Stop project
router.post('/:projectId/stop', async (req, res) => {
  try {
    const { projectId } = req.params;
    const password = (req.body && req.body.password) || readWorkspacePasswordHeader(req);
    // Default: 202, the stop runs on (status 'stopping'); ?wait=true (or
    // "wait": true in the body) answers 200 once the container has stopped
    const wait = req.query.wait === 'true' || req.query.wait === '1' || (req.body && req.body.wait === true);
    const result = await workspaceService.stopProject(projectId, password, { wait });

    res.status(result.accepted ? 202 : 200).json(result);

  } catch (error) {
    console.error('Stop project error:', error);
    let statusCode = 500;
    if (error.message === 'Project not found') statusCode = 404;
    if (error.message === 'Invalid password for protected workspace') statusCode = 401;
    if (error.message === 'Workspace is being rebuilt') statusCode = 409;
    
    res.status(statusCode).json({
      error: 'Failed to stop project',
      message: error.message
    });
  }
});

// Clone project (create multiple workspaces from a source).
// The source workspace's password goes in X-Workspace-Password; body.password
// is the password for the new clones.
// Change memory, CPU cores and /dev/shm. 200 when applied right away (memory,
// CPU) or nothing changed; 202 when the workspace is rebuilt for another
// shared memory size (status 'rebuilding'); ?wait=true answers after it.
router.put('/:projectId/resources', requireWorkspacePassword, async (req, res) => {
  try {
    const { memoryLimit, cpuCores, shmSize } = req.body || {};
    const wait = req.query.wait === 'true' || req.query.wait === '1';
    const result = await workspaceService.updateResources(req.params.projectId, { memoryLimit, cpuCores, shmSize }, { wait });
    res.status(result.accepted ? 202 : 200).json(result);
  } catch (error) {
    console.error('Update resources error:', error);
    let statusCode = 500;
    if (error.message === 'Project not found') statusCode = 404;
    if (error.invalidResources) statusCode = 400;
    if (error.message.startsWith('Workspace is busy')) statusCode = 409;
    res.status(statusCode).json({ error: 'Failed to update resources', message: error.message });
  }
});

router.post('/:projectId/clone', requireWorkspacePassword, async (req, res) => {
  try {
    const { projectId } = req.params;
    const { count, password, keepAiLogins, sudoEnabled } = req.body;

    if (sudoEnabled !== undefined && typeof sudoEnabled !== 'boolean') {
      return res.status(400).json({ error: 'Invalid request', message: 'sudoEnabled must be a boolean' });
    }

    // Validate count
    if (count === undefined || count === null) {
      return res.status(400).json({
        error: 'Missing required fields',
        message: 'count is required'
      });
    }

    const cloneCount = parseInt(count);
    if (!Number.isInteger(cloneCount) || cloneCount < 1 || cloneCount > 50) {
      return res.status(400).json({
        error: 'Invalid count',
        message: 'Clone count must be an integer between 1 and 50'
      });
    }

    // Clones are usually handed to participants and can reach each other's
    // ports inside the Docker network, so code-server must be protected
    const passwordError = validateNewPassword(password);
    if (passwordError) {
      return res.status(400).json({
        error: 'Invalid password',
        message: password ? passwordError : 'A password is required for cloned workspaces'
      });
    }

    // Look up source project for response metadata
    const sourceProject = await workspaceService.getProject(projectId);

    const clones = await workspaceService.cloneProject(projectId, cloneCount, {
      password,
      keepAiLogins: keepAiLogins === true,
      sudoEnabled
    });

    res.status(202).json({
      success: true,
      message: `Cloning ${cloneCount} workspace${cloneCount === 1 ? '' : 's'} from "${sourceProject.projectName}"`,
      sourceProjectId: projectId,
      sourceProjectName: sourceProject.projectName,
      clones,
      totalCount: cloneCount
    });

  } catch (error) {
    console.error('Clone project error:', error);
    let statusCode = 500;
    if (error.message === 'Source project not found' || error.message === 'Project not found') statusCode = 404;
    if (error.message.includes('Cannot clone') || error.message.includes('Clone count') || error.message.includes('Cannot create')) statusCode = 400;
    if (error.message === 'Workspace is being rebuilt') statusCode = 409;

    res.status(statusCode).json({
      error: 'Failed to clone project',
      message: error.message
    });
  }
});

// Get project notes
router.get('/:projectId/notes', async (req, res) => {
  try {
    const { projectId } = req.params;
    const notes = await workspaceService.getProjectNotes(projectId);
    
    res.json({
      success: true,
      notes: notes || ''
    });

  } catch (error) {
    console.error('Get project notes error:', error);
    const statusCode = error.message === 'Project not found' ? 404 : 500;
    res.status(statusCode).json({
      error: 'Failed to get project notes',
      message: error.message
    });
  }
});

// Update project notes
router.put('/:projectId/notes', async (req, res) => {
  try {
    const { projectId } = req.params;
    const { notes } = req.body;

    // Validate notes length (limit to 10KB)
    if (notes && notes.length > 10240) {
      return res.status(400).json({
        error: 'Notes too long',
        message: 'Notes must be less than 10KB'
      });
    }

    await workspaceService.updateProjectNotes(projectId, notes || '');

    res.json({
      success: true,
      message: 'Notes updated successfully'
    });

  } catch (error) {
    console.error('Update project notes error:', error);
    const statusCode = error.message === 'Project not found' ? 404 : 500;
    res.status(statusCode).json({
      error: 'Failed to update project notes',
      message: error.message
    });
  }
});

// Update project name
router.put('/:projectId/name', async (req, res) => {
  try {
    const { projectId } = req.params;
    const { name } = req.body;

    if (!name || typeof name !== 'string') {
      return res.status(400).json({
        error: 'Invalid name',
        message: 'Project name is required and must be a string'
      });
    }

    if (name.trim().length === 0 || name.trim().length > 100) {
      return res.status(400).json({
        error: 'Invalid name',
        message: 'Project name must be between 1 and 100 characters'
      });
    }

    const result = await workspaceService.updateProjectName(projectId, name);

    res.json(result);

  } catch (error) {
    console.error('Update project name error:', error);
    let statusCode = 500;
    if (error.message === 'Project not found') statusCode = 404;
    if (error.message.includes('Project name')) statusCode = 400;

    res.status(statusCode).json({
      error: 'Failed to update project name',
      message: error.message
    });
  }
});

// Update project group
router.put('/:projectId/group', async (req, res) => {
  try {
    const { projectId } = req.params;
    const { group } = req.body;

    if (!group || typeof group !== 'string') {
      return res.status(400).json({
        error: 'Invalid group',
        message: 'Group name is required and must be a string'
      });
    }

    const result = await workspaceService.updateProjectGroup(projectId, group);

    res.json(result);

  } catch (error) {
    console.error('Update project group error:', error);
    let statusCode = 500;
    if (error.message === 'Project not found') statusCode = 404;
    if (error.message.includes('Group name')) statusCode = 400;

    res.status(statusCode).json({
      error: 'Failed to update project group',
      message: error.message
    });
  }
});

// Update workspace password
router.put('/:projectId/password', async (req, res) => {
  try {
    const { projectId } = req.params;
    const { currentPassword, newPassword, removePassword } = req.body;

    // Validate new password if provided
    if (newPassword) {
      const passwordError = validateNewPassword(newPassword);
      if (passwordError) {
        return res.status(400).json({ error: 'Invalid password', message: passwordError });
      }
    }

    if (!newPassword && !removePassword) {
      return res.status(400).json({
        error: 'Invalid request',
        message: 'Either newPassword or removePassword must be provided'
      });
    }

    const result = await workspaceService.updatePassword(projectId, {
      currentPassword,
      newPassword,
      removePassword: !!removePassword
    });

    res.json({
      success: true,
      message: removePassword ? 'Password protection removed' : 'Password updated successfully',
      passwordProtected: result.passwordProtected
    });

  } catch (error) {
    console.error('Update password error:', error);
    let statusCode = 500;
    if (error.message === 'Project not found') statusCode = 404;
    if (error.message === 'Invalid current password') statusCode = 401;
    if (error.message === 'Current password is required for protected workspaces') statusCode = 401;
    if (error.message.includes('Password must be')) statusCode = 400;

    res.status(statusCode).json({
      error: 'Failed to update password',
      message: error.message
    });
  }
});

// Get disk usage for a project
router.get('/:projectId/disk-usage', async (req, res) => {
  try {
    const { projectId } = req.params;
    const diskUsage = await workspaceService.getProjectDiskUsage(projectId);

    res.json({
      success: true,
      diskUsage
    });

  } catch (error) {
    console.error('Get disk usage error:', error);
    const statusCode = error.message === 'Project not found' ? 404 : 500;
    res.status(statusCode).json({
      error: 'Failed to get disk usage',
      message: error.message
    });
  }
});

// Get squid proxy logs for a project
router.get('/:projectId/squid-logs', requireWorkspacePassword, async (req, res) => {
  try {
    const { projectId } = req.params;
    const lines = clampInt(req.query.lines, 50, 1, 500);

    // Get workspace IP address
    const ipAddress = await workspaceService.getProxyIp(projectId);
    if (!ipAddress) {
      return res.status(404).json({
        success: false,
        message: 'Workspace not found or not using proxy'
      });
    }

    // Get squid logs filtered by IP
    const logs = await proxyLogs.getSquidLogsForWorkspace(ipAddress, lines, workspaceService.getProxyIpSince(projectId));

    res.json({
      success: true,
      logs,
      ipAddress
    });

  } catch (error) {
    console.error('Get squid logs error:', error);
    const statusCode = error.message === 'Project not found' ? 404 : 500;
    res.status(statusCode).json({
      error: 'Failed to get squid logs',
      message: error.message
    });
  }
});

// Get LLM conversations for a project. Default: one small summary per
// capture (agent captures resend the whole history and reach several MB
// each); ?full=true returns the complete captures as before.
router.get('/:projectId/llm-conversations', requireWorkspacePassword, async (req, res) => {
  try {
    const { projectId } = req.params;
    const {
      limit = 100,
      offset = 0,
      model,
      dateFrom,
      dateTo,
      full
    } = req.query;

    const ipAddress = await workspaceService.getProxyIp(projectId);
    if (!ipAddress) {
      return res.status(404).json({
        success: false,
        message: 'Workspace not found or not using proxy'
      });
    }

    const lim = clampInt(limit, 100, 1, 1000);
    const off = clampInt(offset, 0, 0, 100000);
    const filters = { model, dateFrom, dateTo };

    if (full === 'true' || full === '1') {
      const conversations = await proxyLogs.getLLMConversationsForWorkspace(ipAddress, lim, off, filters);
      return res.json({ success: true, projectId, ipAddress, conversations, count: conversations.length });
    }

    const { conversations, total, nextOffset } = await proxyLogs.getLLMConversationSummaries(ipAddress, lim, off, filters);
    res.json({
      success: true,
      projectId,
      ipAddress,
      summary: true,
      conversations,
      count: conversations.length,
      total,
      offset: off,
      limit: lim,
      nextOffset
    });

  } catch (error) {
    console.error('Get LLM conversations error:', error);
    res.status(500).json({
      error: 'Failed to get LLM conversations',
      message: error.message
    });
  }
});

// Get one complete LLM capture (:file = capture file name without .json, as
// in the summaries' _file)
router.get('/:projectId/llm-conversations/:file', requireWorkspacePassword, async (req, res) => {
  try {
    const { projectId, file } = req.params;
    // Becomes a file name inside the mitmproxy container (see DELETE below)
    if (!/^[0-9A-Za-z-]{1,64}$/.test(file)) {
      return res.status(400).json({ success: false, message: 'Invalid conversation id' });
    }

    const ipAddress = await workspaceService.getProxyIp(projectId);
    if (!ipAddress) {
      return res.status(404).json({
        success: false,
        message: 'Workspace not found or not using proxy'
      });
    }

    const conversation = await proxyLogs.getLLMConversation(ipAddress, file);
    if (!conversation) {
      return res.status(404).json({ success: false, message: 'Conversation not found' });
    }
    res.json({ success: true, projectId, conversation });

  } catch (error) {
    console.error('Get LLM conversation error:', error);
    res.status(500).json({
      error: 'Failed to get LLM conversation',
      message: error.message
    });
  }
});

// Get recorded domains for a workspace (for whitelist generation)
router.get('/:projectId/recorded-domains', requireWorkspacePassword, async (req, res) => {
  try {
    const { projectId } = req.params;

    const ipAddress = await workspaceService.getProxyIp(projectId);
    if (!ipAddress) {
      return res.status(404).json({
        success: false,
        message: 'Workspace not found or not using proxy'
      });
    }

    const domains = await proxyLogs.getRecordedDomainsForWorkspace(ipAddress);
    const categorized = proxyLogs.categorizeDomainsForDisplay(domains);

    res.json({
      success: true,
      projectId,
      ipAddress,
      domains,
      categorized,
      totalDomains: Object.keys(domains).length
    });

  } catch (error) {
    console.error('Get recorded domains error:', error);
    res.status(500).json({
      error: 'Failed to get recorded domains',
      message: error.message
    });
  }
});

// Generate documentation from LLM conversations
router.post('/:projectId/generate-documentation', requireWorkspacePassword, async (req, res) => {
  try {
    const { projectId } = req.params;
    const { format = 'markdown', type = 'clean' } = req.body;

    const ipAddress = await workspaceService.getProxyIp(projectId);
    if (!ipAddress) {
      return res.status(404).json({
        success: false,
        message: 'Workspace not found'
      });
    }

    const conversations = await proxyLogs.getLLMConversationsForWorkspace(
      ipAddress,
      10000  // Get all
    );

    const { generateDocumentationFromConversations } = require('../services/documentation');
    const documentation = generateDocumentationFromConversations(conversations, format, type);

    res.json({
      success: true,
      projectId,
      format,
      type,
      documentation,
      conversationCount: conversations.length
    });

  } catch (error) {
    console.error('Generate documentation error:', error);
    res.status(500).json({
      success: false,
      error: 'Failed to generate documentation',
      message: error.message
    });
  }
});

// Delete all LLM conversations for a project
router.delete('/:projectId/llm-conversations', requireWorkspacePassword, async (req, res) => {
  try {
    const { projectId } = req.params;

    const ipAddress = await workspaceService.getProxyIp(projectId);
    if (!ipAddress) {
      return res.status(404).json({
        success: false,
        message: 'Workspace not found'
      });
    }

    await proxyLogs.deleteAllLLMConversations(ipAddress);

    res.json({
      success: true,
      message: 'All conversations deleted successfully'
    });

  } catch (error) {
    console.error('Delete all conversations error:', error);
    res.status(500).json({
      success: false,
      error: 'Failed to delete conversations',
      message: error.message
    });
  }
});

// Delete a specific LLM conversation
router.delete('/:projectId/llm-conversations/:timestamp', requireWorkspacePassword, async (req, res) => {
  try {
    const { projectId, timestamp } = req.params;

    // The value becomes a file name inside the mitmproxy container. Express
    // has already decoded %2F, so allow only the characters capture file
    // names use (e.g. 2026-01-01T12-00-00-123456 or ...-ws).
    if (!/^[0-9A-Za-z-]{1,64}$/.test(timestamp)) {
      return res.status(400).json({ success: false, message: 'Invalid conversation id' });
    }

    const ipAddress = await workspaceService.getProxyIp(projectId);
    if (!ipAddress) {
      return res.status(404).json({
        success: false,
        message: 'Workspace not found'
      });
    }

    await proxyLogs.deleteLLMConversation(ipAddress, timestamp);

    res.json({
      success: true,
      message: 'Conversation deleted successfully'
    });

  } catch (error) {
    console.error('Delete conversation error:', error);
    res.status(500).json({
      success: false,
      error: 'Failed to delete conversation',
      message: error.message
    });
  }
});

// ---- Workspace port aliases (custom subdomains) ----

// Auto-detected listening TCP ports inside the workspace container
router.get('/:projectId/ports', requireWorkspacePassword, async (req, res) => {
  try {
    const { projectId } = req.params;
    const project = workspaceService.projects.get(projectId);
    if (!project) return res.status(404).json({ error: 'Project not found' });

    const ports = await runtime.getListeningPorts(projectId);
    res.json({ success: true, ports });
  } catch (error) {
    console.error('Get ports error:', error);
    res.status(500).json({ error: 'Failed to get ports', message: error.message });
  }
});

// List aliases for a project
router.get('/:projectId/aliases', requireWorkspacePassword, async (req, res) => {
  try {
    const { projectId } = req.params;
    const aliases = aliasesService.listForProject(workspaceService, projectId);
    res.json({ success: true, aliases: aliases.map(a => aliasesService.sanitize(a)) });
  } catch (error) {
    res.status(aliasErrorStatus(error.code)).json({ error: error.message });
  }
});

// Create alias
router.post('/:projectId/aliases', requireWorkspacePassword, async (req, res) => {
  try {
    const { projectId } = req.params;
    const { subdomain, port, authProtected, authUsername, authPassword } = req.body || {};
    const alias = await aliasesService.addAlias(workspaceService, projectId, {
      subdomain, port, authProtected, authUsername, authPassword
    });
    res.status(201).json({ success: true, alias });
  } catch (error) {
    if (!error.code) console.error('Create alias error:', error);
    res.status(aliasErrorStatus(error.code)).json({ error: error.message });
  }
});

// Update alias (change port and/or auth)
router.put('/:projectId/aliases/:subdomain', requireWorkspacePassword, async (req, res) => {
  try {
    const { projectId, subdomain } = req.params;
    const { port, authProtected, authUsername, authPassword } = req.body || {};
    const alias = await aliasesService.updateAlias(workspaceService, projectId, subdomain, {
      port, authProtected, authUsername, authPassword
    });
    res.json({ success: true, alias });
  } catch (error) {
    if (!error.code) console.error('Update alias error:', error);
    res.status(aliasErrorStatus(error.code)).json({ error: error.message });
  }
});

// Delete alias
router.delete('/:projectId/aliases/:subdomain', requireWorkspacePassword, async (req, res) => {
  try {
    const { projectId, subdomain } = req.params;
    await aliasesService.removeAlias(workspaceService, projectId, subdomain);
    res.json({ success: true });
  } catch (error) {
    if (!error.code) console.error('Delete alias error:', error);
    res.status(aliasErrorStatus(error.code)).json({ error: error.message });
  }
});

module.exports = router;