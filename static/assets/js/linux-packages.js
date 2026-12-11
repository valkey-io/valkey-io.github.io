// The Packages section of a release page: choosing an operating system shows
// the commands that add the Valkey repository for it and install Valkey.
// copy-code.js handles the copy buttons, so the blocks only need its markup.
(function() {
    // Each step is [description, command]. repo is the release line's
    // repository, e.g. https://download.valkey.io/packaging/valkey-9.2.
    //
    // Distributions ship their own valkey packages, often a newer version than
    // an older release line's (Debian 13 has 8.1). Each package manager would
    // pick the higher version, so the Valkey repository is given priority over
    // the distribution's. None of them downgrade an installed newer release:
    // data files written by a newer Valkey may not load in an older one.
    function rpmSteps(repo, key, line, os, name) {
        return [
            ['Import the GPG key:', 'sudo rpm --import ' + key],
            ['Add the repository:',
                "sudo tee /etc/yum.repos.d/valkey.repo << 'EOF'\n" +
                '[valkey]\n' +
                'name=Valkey ' + line + ' Packages for ' + name + '\n' +
                'baseurl=' + repo + '/rpm/' + os + '/$basearch/\n' +
                'enabled=1\n' +
                'gpgcheck=1\n' +
                'gpgkey=' + key + '\n' +
                // Lower is preferred; dnf's default is 99.
                'priority=10\n' +
                'EOF'],
            ['Install Valkey:', 'sudo dnf makecache\nsudo dnf install valkey'],
            ['Start Valkey:', 'sudo systemctl enable --now valkey']
        ];
    }

    function suseSteps(repo, key, line, os) {
        return [
            ['Import the GPG key:', 'sudo rpm --import ' + key],
            // zypper refuses an alias that already exists, so a repository
            // left from another release line is removed first. When there is
            // none, the error is harmless.
            ['Add the repository:',
                'sudo zypper removerepo valkey 2>/dev/null\n' +
                // Lower is preferred; zypper's default is 99.
                'sudo zypper addrepo --gpgcheck --refresh --priority 10 \\\n' +
                '  ' + repo + '/rpm/' + os + '/\\$basearch/ \\\n' +
                '  valkey'],
            ['Install Valkey:', 'sudo zypper refresh\nsudo zypper install valkey'],
            ['Start Valkey:', 'sudo systemctl enable --now valkey']
        ];
    }

    function debSteps(repo, key, line, os) {
        return [
            ['Install the tools to fetch the key:',
                'sudo apt-get update\nsudo apt-get install -y curl gpg'],
            // --yes: the keyring is already there when the steps run again,
            // or for another release line, and gpg won't overwrite it unasked.
            ['Import the GPG key:',
                'curl -fsSL ' + key + ' \\\n' +
                '  | sudo gpg --dearmor --yes -o /usr/share/keyrings/valkey-archive-keyring.gpg'],
            ['Add the repository:',
                'ARCH=$(dpkg --print-architecture)\n' +
                'echo "deb [signed-by=/usr/share/keyrings/valkey-archive-keyring.gpg] ' +
                repo + '/deb/' + os + '/ ${ARCH}/" \\\n' +
                '  | sudo tee /etc/apt/sources.list.d/valkey.list'],
            // 900 beats the distribution's 500. Below 1000, apt never
            // downgrades an installed package.
            ['Prefer the Valkey repository over the distribution\'s packages:',
                "sudo tee /etc/apt/preferences.d/valkey.pref << 'EOF'\n" +
                'Package: valkey*\n' +
                'Pin: origin ' + new URL(repo).hostname + '\n' +
                'Pin-Priority: 900\n' +
                'EOF'],
            ['Install Valkey:', 'sudo apt-get update\nsudo apt-get install -y valkey-server'],
            ['Start Valkey:', 'sudo systemctl enable --now valkey-server']
        ];
    }

    const STEPS = { rpm: rpmSteps, suse: suseSteps, deb: debSteps };

    function render(section, select) {
        const steps = section.querySelector('.linux-packages-steps');
        const list = section.querySelector('.linux-packages-list');
        const option = select.selectedOptions[0];
        const build = option && STEPS[option.dataset.type];
        list.replaceChildren();
        if (!select.value || !build) {
            steps.hidden = true;
            return;
        }

        const block = section.querySelector('.linux-packages-block');
        const commands = build(section.dataset.repo, section.dataset.gpgKey,
            section.dataset.line, select.value, option.textContent);
        for (const [text, command] of commands) {
            const item = document.createElement('li');
            const label = document.createElement('p');
            label.textContent = text;
            const copy = block.content.cloneNode(true);
            copy.querySelector('code').textContent = command;
            item.append(label, copy);
            list.append(item);
        }
        steps.hidden = false;
    }

    function init() {
        for (const section of document.querySelectorAll('.linux-packages')) {
            const select = section.querySelector('.linux-packages-os');
            select.addEventListener('change', function() { render(section, select); });
            // A browser that restores the form on back/forward keeps the choice.
            render(section, select);
        }
    }

    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', init);
    } else {
        init();
    }
})();
