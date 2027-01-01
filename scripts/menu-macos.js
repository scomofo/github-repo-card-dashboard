// Run with /usr/bin/osascript -l JavaScript. The dashboard owns both pipes.
ObjC.import('Cocoa');

function run() {
  const app = $.NSApplication.sharedApplication;
  app.setActivationPolicy($.NSApplicationActivationPolicyAccessory);
  const item = $.NSStatusBar.systemStatusBar.statusItemWithLength($.NSVariableStatusItemLength);
  const input = $.NSFileHandle.fileHandleWithStandardInput;
  const output = $.NSFileHandle.fileHandleWithStandardOutput;
  const center = $.NSNotificationCenter.defaultCenter;
  let pending = '';
  let menu;
  function send(text) {
    output.writeData($(text + '\n').dataUsingEncoding($.NSUTF8StringEncoding));
  }

  function paint(data) {
    item.button.title = data.count ? 'RD · ' + data.count : 'RD';
    item.button.toolTip = 'Repo Dashboard';
    menu = $.NSMenu.alloc.initWithTitle('Repo Dashboard');
    menu.autoenablesItems = false;
    data.rows.forEach(function (row) {
      const entry = $.NSMenuItem.alloc.initWithTitleActionKeyEquivalent(row.title, 'selectEntry:', '');
      entry.target = delegate;
      entry.representedObject = $(row.id);
      entry.enabled = Boolean(row.id);
      menu.addItem(entry);
    });
    item.menu = menu;
  }

  ObjC.registerSubclass({
    name: 'RepoMenuDelegate',
    methods: {
      'selectEntry:': {
        types: ['void', ['id']],
        implementation: function (sender) { send(ObjC.unwrap(sender.representedObject)); }
      },
      'receive:': {
        types: ['void', ['id']],
        implementation: function () {
          const bytes = input.availableData;
          if (!bytes.length) {
            $.NSStatusBar.systemStatusBar.removeStatusItem(item);
            app.terminate(null);
            return;
          }
          pending += ObjC.unwrap($.NSString.alloc.initWithDataEncoding(bytes, $.NSUTF8StringEncoding));
          const lines = pending.split('\n');
          pending = lines.pop();
          lines.forEach(function (line) { if (line) paint(JSON.parse(line)); });
          input.waitForDataInBackgroundAndNotify;
        }
      }
    }
  });
  const delegate = $.RepoMenuDelegate.alloc.init;
  center.addObserverSelectorNameObject(delegate, 'receive:', $.NSFileHandleDataAvailableNotification, input);
  paint({ count: 0, rows: [{ title: 'Starting Repo Dashboard…', id: '' }] });
  input.waitForDataInBackgroundAndNotify;
  send('ready');
  app.run;
}
