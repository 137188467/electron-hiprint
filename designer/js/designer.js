/* =========================================================
 * HiPrint 在线模板设计器
 * 基于客户端内置的 vue-plugin-hiprint 设计引擎，外层为 FastReport 风格界面。
 * 设计/渲染全部在浏览器完成；预览、导出 PDF、直接打印通过 socket.io
 * 调用本地打印服务（electron-hiprint，默认 http://localhost:17521）。
 * ========================================================= */
(function () {
  "use strict";

  // ---------- 运行参数（支持 URL query 覆盖）----------
  var params = new URLSearchParams(location.search);
  var PLUGIN_VERSION = params.get("plugin") || "0.0.60";
  var DEFAULT_HOST = params.get("host") || "http://localhost:17521";
  // 插件位于仓库根的 plugin/ 目录，designer/ 与之同级
  var PLUGIN_BASE = "../plugin/";

  var hiprint = null; // vue-plugin-hiprint 的 hiprint 命名空间
  var hiprintTemplate = null; // 当前设计器实例
  var socket = null; // hiwebSocket.socket（连接本地打印服务）
  var currentScale = 1;
  var statusTimer = null;
  var printerList = [];
  var lastPreviewUrl = null;
  var dataFieldChoices = { text: [], arrays: [], arrayFields: Object.create(null), rows: [] };
  var fieldDatalists = null;
  var propertySelectionKey = null;
  var propertySelectionHandler = null;
  var propertyFieldKind = "text";
  var propertyColumnMode = false;
  var propertyTableField = "";
  var propertyTableElement = null;
  var propertyColumn = null;
  var tableSelectionHandler = null;

  var $ = function (sel) { return document.querySelector(sel); };
  var $$ = function (sel) { return Array.prototype.slice.call(document.querySelectorAll(sel)); };

  // ---------- 小工具 ----------
  var toastTimer = null;
  function toast(msg, type) {
    var el = $("#toast");
    el.textContent = msg;
    el.className = "toast show" + (type ? " " + type : "");
    clearTimeout(toastTimer);
    toastTimer = setTimeout(function () { el.className = "toast"; }, 2400);
  }

  function download(blob, filename) {
    var url = URL.createObjectURL(blob);
    var a = document.createElement("a");
    a.href = url; a.download = filename;
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(function () { URL.revokeObjectURL(url); }, 1500);
  }

  function bufferToBlob(buffer, type) {
    var arr;
    if (buffer instanceof ArrayBuffer) arr = new Uint8Array(buffer);
    else if (buffer && typeof buffer.data !== "undefined") arr = new Uint8Array(buffer.data); // {type:'Buffer',data:[...]}
    else if (Array.isArray(buffer)) arr = new Uint8Array(buffer);
    else if (buffer instanceof Uint8Array) arr = buffer;
    else return null;
    return new Blob([arr], { type: type });
  }

  // ---------- 模态框 ----------
  function openModal(title, bodyHtml, buttons) {
    $("#modalTitle").textContent = title;
    $("#modalBody").innerHTML = bodyHtml;
    var foot = $("#modalFoot");
    foot.innerHTML = "";
    (buttons || []).forEach(function (b) {
      var btn = document.createElement("button");
      btn.className = "btn" + (b.primary ? " primary" : "");
      btn.textContent = b.text;
      if (b.onClick) btn.onclick = b.onClick;
      else if (b.text === "取消") btn.onclick = closeModal;
      foot.appendChild(btn);
    });
    $("#modalMask").classList.add("show");
  }
  function closeModal() {
    $("#modalMask").classList.remove("show");
    $("#modal").classList.remove("wide", "field-dictionary-modal", "di-modal");
  }

  // ---------- 模板 JSON 读写 ----------
  function getTemplateJson() {
    try {
      return JSON.parse(JSON.stringify(hiprintTemplate.getJson()));
    } catch (e) {
      return { panels: [] };
    }
  }

  function countElements(json) {
    var n = 0;
    (json.panels || []).forEach(function (p) { n += (p.printElements || []).length; });
    return n;
  }

  function extractFields(json) {
    var fields = [];
    (json.panels || []).forEach(function (p) {
      (p.printElements || []).forEach(function (el) {
        var o = el.options || {};
        if (o.field && fields.indexOf(o.field) < 0) fields.push(o.field);
        // 表格列字段
        (o.columns || []).forEach(function (row) {
          (row || []).forEach(function (col) {
            if (col && col.field && fields.indexOf(col.field) < 0) fields.push(col.field);
          });
        });
      });
    });
    return fields;
  }

  function refreshStatus() {
    var json = getTemplateJson();
    $("#stCount").textContent = countElements(json);
    var panel = (json.panels || [])[0] || {};
    if (panel.width && panel.height) {
      $("#stPaper").textContent = Math.round(panel.width) + "×" + Math.round(panel.height) + " mm";
    }
    renderFields(extractFields(json));
    buildReportTree();
  }

  function renderFields(fields) {
    var ul = $("#fieldList");
    ul.innerHTML = "";
    if (!fields.length) {
      ul.innerHTML = '<li class="empty">暂无字段</li>';
      return;
    }
    fields.forEach(function (f) {
      var li = document.createElement("li");
      li.innerHTML = "<span>" + f + '</span><span class="tag">复制</span>';
      li.onclick = function () {
        navigator.clipboard && navigator.clipboard.writeText(f);
        toast("已复制字段：" + f, "ok");
      };
      ul.appendChild(li);
    });
  }

  function getData() {
    try {
      return JSON.parse($("#dataEditor").value || "{}");
    } catch (e) {
      toast("测试数据不是合法 JSON", "err");
      return {};
    }
  }

  function addFieldChoice(list, field) {
    if (field && list.indexOf(field) < 0) list.push(field);
  }

  function collectRowFields(value, prefix, fields) {
    if (Array.isArray(value)) {
      addFieldChoice(fields, prefix);
      return;
    }
    if (value && typeof value === "object") {
      Object.keys(value).forEach(function (key) {
        if (!key || key.indexOf(".") >= 0) return;
        collectRowFields(value[key], prefix ? prefix + "." + key : key, fields);
      });
      return;
    }
    addFieldChoice(fields, prefix);
  }

  function collectDataFieldChoices(data) {
    var choices = { text: [], arrays: [], arrayFields: Object.create(null), rows: [] };
    function walk(value, path) {
      if (Array.isArray(value)) {
        if (!path) return;
        addFieldChoice(choices.arrays, path);
        var rowFields = [];
        value.forEach(function (row) { collectRowFields(row, "", rowFields); });
        choices.arrayFields[path] = rowFields;
        rowFields.forEach(function (field) { addFieldChoice(choices.rows, field); });
        return;
      }
      if (value && typeof value === "object") {
        Object.keys(value).forEach(function (key) {
          if (!key || key.indexOf(".") >= 0) return;
          walk(value[key], path ? path + "." + key : key);
        });
        return;
      }
      addFieldChoice(choices.text, path);
    }
    walk(data, "");
    return choices;
  }

  function ensureFieldDatalists() {
    if (fieldDatalists) return;
    fieldDatalists = {
      text: document.createElement("datalist"),
      table: document.createElement("datalist")
    };
    fieldDatalists.text.id = "hiprint-field-suggestions";
    fieldDatalists.table.id = "hiprint-table-field-suggestions";
    Object.keys(fieldDatalists).forEach(function (key) { document.body.appendChild(fieldDatalists[key]); });
  }

  function fillFieldDatalist(list, fields, prefix) {
    list.textContent = "";
    fields.forEach(function (field) {
      var option = document.createElement("option");
      option.value = (prefix || "") + field;
      option.textContent = field;
      list.appendChild(option);
    });
  }

  function findOptionControl(labelText) {
    var rows = $$("#PrintElementOptionSetting .hiprint-option-item");
    for (var i = 0; i < rows.length; i++) {
      var label = rows[i].querySelector(".hiprint-option-item-label");
      if (label && label.textContent.trim() === labelText) {
        return rows[i].querySelector("input, textarea, select");
      }
    }
    return null;
  }

  function refreshColumnFieldControl() {
    var titleInput = findOptionControl("标题");
    if (titleInput) {
      titleInput.removeAttribute("list");
      titleInput.setAttribute("title", "列标题");
    }
    if (!propertyColumnMode || !propertyTableElement || !propertyColumn || !titleInput) return;

    var titleRow = titleInput.closest(".hiprint-option-item");
    var panel = titleRow && titleRow.closest(".hiprint-option-items");
    if (!panel) return;

    var row = panel.querySelector("[data-hiprint-column-field]");
    if (!row) {
      row = document.createElement("div");
      row.className = "hiprint-option-item hiprint-option-item-row";
      row.setAttribute("data-hiprint-column-field", "1");

      var label = document.createElement("div");
      label.className = "hiprint-option-item-label";
      label.textContent = "字段名";
      label.htmlFor = "hiprint-column-field-select";

      var field = document.createElement("div");
      field.className = "hiprint-option-item-field";
      var select = document.createElement("select");
      select.id = "hiprint-column-field-select";
      select.setAttribute("aria-label", "字段名");
      select.addEventListener("change", function () {
        var fieldName = select.value;
        if (!propertyColumn || !propertyTableElement || !fieldName) return;
        propertyColumn.field = fieldName;
        propertyColumn.columnId = fieldName;
        if (propertyColumn.target && propertyColumn.target.attr) {
          propertyColumn.target.attr("column-id", fieldName);
        }
        propertyTableElement.updateDesignViewFromOptions();
        var selected = getTableColumns(propertyTableElement).filter(function (item) {
          return item.column === propertyColumn;
        })[0];
        treeSelectedColumnKey = selected ? selected.key : null;
        refreshStatus();
      });
      field.appendChild(select);
      row.appendChild(label);
      row.appendChild(field);
      titleRow.parentNode.insertBefore(row, titleRow.nextSibling);
    }

    var select = row.querySelector("select");
    var fields = propertyTableElement.options && Array.isArray(propertyTableElement.options.fields)
      ? propertyTableElement.options.fields : [];
    var currentField = String(propertyColumn.field || "");
    var signature = JSON.stringify({ fields: fields, current: currentField });
    if (row.dataset.fieldsSignature === signature) {
      select.value = currentField;
      return;
    }
    row.dataset.fieldsSignature = signature;
    select.textContent = "";
    var found = false;
    fields.forEach(function (item) {
      var fieldName = String(item && item.field || "").trim();
      if (!fieldName) return;
      var option = document.createElement("option");
      option.value = fieldName;
      option.textContent = item.text && item.text !== fieldName
        ? item.text + " (" + fieldName + ")"
        : fieldName;
      select.appendChild(option);
      if (fieldName === currentField) found = true;
    });
    if (currentField && !found) {
      var currentOption = document.createElement("option");
      currentOption.value = currentField;
      currentOption.textContent = currentField + "（当前）";
      select.appendChild(currentOption);
    }
    if (!select.options.length) {
      var empty = document.createElement("option");
      empty.value = "";
      empty.textContent = "未配置字段字典";
      select.appendChild(empty);
      select.disabled = true;
    } else {
      select.disabled = false;
      select.value = currentField;
    }
  }

  function getTableFields(table) {
    return table && table.options && Array.isArray(table.options.fields) ? table.options.fields : [];
  }

  function countTableColumnField(table, field) {
    var count = 0;
    var rows = table && table.options && Array.isArray(table.options.columns) ? table.options.columns : [];
    rows.forEach(function (row) {
      var columns = row && Array.isArray(row.columns) ? row.columns : row;
      if (!Array.isArray(columns)) return;
      columns.forEach(function (column) {
        if (column && String(column.field || "") === field) count++;
      });
    });
    return count;
  }

  function refreshTableFieldsControl() {
    var table = propertyTableElement;
    var fieldInput = findOptionControl("字段名");
    if (!table || propertyColumnMode || !fieldInput || fieldInput.tagName !== "INPUT") return;

    var fieldRow = fieldInput.closest(".hiprint-option-item");
    var panel = fieldRow && fieldRow.closest(".hiprint-option-items");
    if (!panel) return;
    var row = panel.querySelector("[data-hiprint-table-fields]");
    if (!row) {
      row = document.createElement("div");
      row.className = "hiprint-option-item hiprint-option-item-row";
      row.setAttribute("data-hiprint-table-fields", "1");
      var label = document.createElement("div");
      label.className = "hiprint-option-item-label";
      label.textContent = "字段字典";
      var field = document.createElement("div");
      field.className = "hiprint-option-item-field";
      var button = document.createElement("button");
      button.type = "button";
      button.className = "hiprint-option-item-settingBtn";
      button.setAttribute("aria-label", "编辑表格字段字典");
      button.addEventListener("mousedown", function (event) { event.stopPropagation(); });
      button.addEventListener("click", function () { openTableFieldDictionary(propertyTableElement); });
      field.appendChild(button);
      row.appendChild(label);
      row.appendChild(field);
      fieldRow.parentNode.insertBefore(row, fieldRow.nextSibling);
    }

    var fields = getTableFields(table);
    var signature = table.id + ":" + JSON.stringify(fields);
    var button = row.querySelector("button");
    var label = "编辑字段字典（" + fields.length + "）";
    if (row.dataset.tableFieldsSignature === signature && button.textContent === label) return;
    row.dataset.tableFieldsSignature = signature;
    button.textContent = label;
  }

  function openTableFieldDictionary(table) {
    if (!table || !table.options) return;
    var fields = getTableFields(table).map(function (item) {
      return Object.assign({}, item, {
        text: String(item && item.text || ""),
        field: String(item && item.field || "")
      });
    });

    openModal("表格字段字典",
      '<div class="fd-toolbar">' +
      '<button type="button" class="btn sm primary" id="fdAdd">添加字段</button>' +
      '<button type="button" class="btn sm" id="fdImportData">导入字典</button>' +
      '<span class="fd-count" id="fdCount"></span></div>' +
      '<p class="fd-help">字段字典用于表头字段选择和列属性的字段下拉。修改或删除字典不会自动修改已经绑定的表格列。</p>' +
      '<div class="fd-table"><div class="fd-row fd-head">' +
      '<span>序号</span><span>显示名</span><span>字段名</span><span>使用情况</span><span>操作</span></div>' +
      '<div class="fd-rows" id="fdRows"></div></div>' +
      '<div class="fd-error" id="fdError"></div>',
      [{ text: "取消" }, {
        text: "保存", primary: true, onClick: function () {
          var cleaned = [];
          var seen = Object.create(null);
          for (var i = 0; i < fields.length; i++) {
            var item = fields[i];
            var field = String(item.field || "").trim();
            var text = String(item.text || "").trim();
            if (!field) {
              showDictionaryError("第 " + (i + 1) + " 行的字段名不能为空", i, "field");
              return;
            }
            if (!/^[A-Za-z0-9_$.\-\u4e00-\u9fa5]+$/.test(field)) {
              showDictionaryError("字段名只能包含文字、数字、下划线、$、点或短横线", i, "field");
              return;
            }
            if (seen[field]) {
              showDictionaryError("字段名重复：" + field, i, "field");
              return;
            }
            if (/[<>]/.test(text)) {
              showDictionaryError("显示名不能包含尖括号", i, "text");
              return;
            }
            seen[field] = true;
            var saved = Object.assign({}, item);
            saved.text = text || field;
            saved.field = field;
            cleaned.push(saved);
          }

          table.options.fields = cleaned;
          table.updateDesignViewFromOptions();
          var templateId = table.templateId || (hiprintTemplate && hiprintTemplate.id);
          if (templateId && window.hinnn && window.hinnn.event) {
            window.hinnn.event.trigger("hiprintTemplateDataChanged_" + templateId, "修改表格字段字典");
          }
          refreshTableFieldsControl();
          refreshStatus();
          closeModal();
          toast("字段字典已保存", "ok");
        }
      }]);
    $("#modal").classList.add("field-dictionary-modal");

    function showDictionaryError(message, index, kind) {
      $("#fdError").textContent = message;
      var row = $("#fdRows").children[index];
      var input = row && row.querySelector("[data-fd-" + kind + "]");
      if (input) input.focus();
    }

    function updateCounts() {
      $("#fdCount").textContent = fields.length + " 个字段";
      $$("#fdRows .fd-row").forEach(function (row) {
        var field = row.dataset.field || "";
        var used = field ? countTableColumnField(table, field) : 0;
        row.querySelector(".fd-usage").textContent = used ? used + " 列使用" : "未使用";
      });
    }

    function renderRows(focusIndex, kind) {
      var list = $("#fdRows");
      list.textContent = "";
      if (!fields.length) {
        var empty = document.createElement("div");
        empty.className = "fd-empty";
        empty.textContent = "暂无字段，可点击“添加字段”或从测试数据导入。";
        list.appendChild(empty);
      }
      fields.forEach(function (item, index) {
        var row = document.createElement("div");
        row.className = "fd-row";
        row.dataset.field = item.field;

        var number = document.createElement("span");
        number.className = "fd-number";
        number.textContent = String(index + 1);

        var titleInput = document.createElement("input");
        titleInput.className = "fd-input";
        titleInput.type = "text";
        titleInput.value = item.text;
        titleInput.placeholder = "例如：商品名称";
        titleInput.setAttribute("aria-label", "第 " + (index + 1) + " 个字段显示名");
        titleInput.dataset.fdText = "1";
        titleInput.addEventListener("input", function () {
          item.text = this.value;
          $("#fdError").textContent = "";
        });

        var fieldInput = document.createElement("input");
        fieldInput.className = "fd-input";
        fieldInput.type = "text";
        fieldInput.value = item.field;
        fieldInput.placeholder = "例如：name";
        fieldInput.spellcheck = false;
        fieldInput.setAttribute("aria-label", "第 " + (index + 1) + " 个字段名");
        fieldInput.dataset.fdField = "1";
        fieldInput.addEventListener("input", function () {
          item.field = this.value;
          row.dataset.field = this.value.trim();
          $("#fdError").textContent = "";
          updateCounts();
        });

        var usage = document.createElement("span");
        usage.className = "fd-usage";

        var actions = document.createElement("div");
        actions.className = "fd-actions";
        ["up", "down", "delete"].forEach(function (action) {
          var button = document.createElement("button");
          button.type = "button";
          button.className = "fd-action" + (action === "delete" ? " danger" : "");
          button.textContent = action === "up" ? "↑" : action === "down" ? "↓" : "删除";
          button.title = action === "up" ? "上移" : action === "down" ? "下移" : "删除字段";
          button.disabled = action === "up" && index === 0 || action === "down" && index === fields.length - 1;
          button.addEventListener("click", function () {
            if (action === "delete") fields.splice(index, 1);
            else {
              var target = index + (action === "up" ? -1 : 1);
              if (target < 0 || target >= fields.length) return;
              var moved = fields.splice(index, 1)[0];
              fields.splice(target, 0, moved);
            }
            $("#fdError").textContent = "";
            renderRows();
          });
          actions.appendChild(button);
        });

        row.appendChild(number);
        row.appendChild(titleInput);
        row.appendChild(fieldInput);
        row.appendChild(usage);
        row.appendChild(actions);
        list.appendChild(row);
      });
      $("#fdError").textContent = "";
      updateCounts();
      if (focusIndex != null) {
        var targetRow = list.children[focusIndex];
        var input = targetRow && targetRow.querySelector("[data-fd-" + (kind || "text") + "]");
        if (input) { input.focus(); input.select(); }
      }
    }

    $("#fdAdd").addEventListener("click", function () {
      fields.push({ text: "", field: "" });
      renderRows(fields.length - 1, "text");
    });
    $("#fdImportData").addEventListener("click", function () {
      var selectedArray = false;
      try {
        var data = JSON.parse($("#dataEditor").value || "{}");
        selectedArray = Array.isArray(getValueAtPath(data, dataSelectedPath));
      } catch (e) {}
      if (!selectedArray) {
        closeModal();
        showSideTab("data");
        toast("请先在数据页签选择数组字段，再回到表格字段字典点击“导入字典”", "err");
        return;
      }
      closeModal();
      importDictionaryFromData(table);
    });
    renderRows();
    var firstInput = $("#fdRows input");
    if (firstInput) firstInput.focus();
  }

  function refreshFieldSuggestions() {
    ensureFieldDatalists();
    fillFieldDatalist(fieldDatalists.text, dataFieldChoices.text);
    fillFieldDatalist(fieldDatalists.table, dataFieldChoices.arrays);

    if (propertyColumnMode) {
      refreshColumnFieldControl();
      return;
    }
    if (propertyFieldKind === "table") refreshTableFieldsControl();

    var fieldInput = findOptionControl("字段名");
    if (!fieldInput || fieldInput.tagName !== "INPUT") return;
    fieldInput.dataset.fieldKind = propertyFieldKind;
    fieldInput.setAttribute("list", propertyFieldKind === "table" ? fieldDatalists.table.id : fieldDatalists.text.id);
    fieldInput.setAttribute("title", "可手动输入，也可从测试数据中选择字段");
    if (!fieldInput.dataset.hiprintFieldSuggestions) {
      fieldInput.dataset.hiprintFieldSuggestions = "1";
      fieldInput.addEventListener("input", function () {
        if (this.dataset.fieldKind === "table") propertyTableField = this.value.trim();
      });
    }
  }

  // ---------- 报告结构树（迁移 FastReport Report Tree） ----------
  var treeSelectedId = null;
  var treeSelectedColumnKey = null;
  var TYPE_NAME = {
    text: "文本", longText: "长文", image: "图片", table: "表格", emptyTable: "空白表格",
    html: "HTML", customText: "自定义文本", hline: "横线", vline: "竖线",
    rect: "矩形", oval: "椭圆", barcode: "条形码", qrcode: "二维码"
  };
  var TYPE_ICON = {
    text: "T", longText: "¶", image: "▣", table: "▦", emptyTable: "▦", html: "<>",
    customText: "T", hline: "─", vline: "│", rect: "□", oval: "○", barcode: "‖", qrcode: "▩"
  };

  function elementLabel(el) {
    var o = el.options || {};
    var pet = el.printElementType || {};
    var type = pet.type || String(pet.tid || el.tid || "").split(".").pop();
    var name = o.title || o.testData || o.field || "";
    var text = (name ? String(name) : (TYPE_NAME[type] || type || "元素"));
    if (o.field && text.indexOf(o.field) < 0) text += " [" + o.field + "]";
    return { icon: TYPE_ICON[type] || "▪", text: text, type: type };
  }

  function getTableColumns(el) {
    if (!el || !el.designTarget || !el.designTarget.length) return [];
    var cells = el.designTarget.find(".hiprint-printElement-tableTarget").eq(0).find("thead td");
    var columns = [], seen = [];
    cells.each(function (index, cell) {
      var id = cell.getAttribute("id") || cell.getAttribute("column-id");
      var column = id && el.getColumnByColumnId(id);
      if (!column || seen.indexOf(column) >= 0) return;
      seen.push(column);
      var title = String(column.title || "").trim() || "未命名列";
      var field = String(column.field || "").trim();
      var keyId = column.id || column.columnId || column.field || index;
      columns.push({
        column: column,
        cell: cell,
        key: el.id + ":column:" + keyId,
        label: field ? title + " [" + field + "]" : title
      });
    });
    return columns;
  }

  function treeNode(icon, text, leaf) {
    var d = document.createElement("div");
    d.className = "node";
    d.innerHTML = '<span class="caret' + (leaf ? " leaf" : "") + '"><svg><use href="#ic-caret"/></svg></span>' +
      '<span class="t-icon"></span><span class="t-label"></span>';
    d.querySelector(".t-icon").textContent = icon;
    d.querySelector(".t-label").textContent = text;
    return d;
  }

  function buildReportTree() {
    var box = $("#reportTree");
    if (!box) return;
    var collapsed = {};
    $$("#reportTree li[data-tree-key]").forEach(function (li) {
      if (li.classList.contains("collapsed")) collapsed[li.dataset.treeKey] = true;
    });
    var json = getTemplateJson();
    var q = ($("#treeSearch").value || "").trim().toLowerCase();
    box.innerHTML = "";
    var panels = json.panels || [];
    if (!panels.length) { box.innerHTML = '<div class="empty">空模板</div>'; return; }
    var root = document.createElement("ul");
    var modelPanels = (hiprintTemplate && hiprintTemplate.printPanels) || [];
    panels.forEach(function (p, pi) {
      var li = document.createElement("li");
      var panelKey = "panel:" + pi;
      li.dataset.treeKey = panelKey;
      if (!q && collapsed[panelKey]) li.classList.add("collapsed");
      var node = treeNode("▤", "页 " + (pi + 1) + "（" + Math.round(p.width || 0) + "×" + Math.round(p.height || 0) + "mm）", false);
      node.addEventListener("click", function () { li.classList.toggle("collapsed"); });
      li.appendChild(node);
      var ul = document.createElement("ul");
      // getJson() 不含 id/tid，元素列表读运行时模型（顺序与 JSON 一致）
      var mels = (modelPanels[pi] && modelPanels[pi].printElements) || [];
      mels.forEach(function (el) {
        var lb = elementLabel(el);
        var columns = lb.type === "table" ? getTableColumns(el) : [];
        var elementMatches = !q || (lb.text + " " + lb.type).toLowerCase().indexOf(q) >= 0;
        var visibleColumns = q && !elementMatches ? columns.filter(function (item) {
          return item.label.toLowerCase().indexOf(q) >= 0;
        }) : columns;
        if (q && !elementMatches && !visibleColumns.length) return;
        var cli = document.createElement("li");
        var elementKey = "element:" + el.id;
        cli.dataset.treeKey = elementKey;
        if (!q && collapsed[elementKey]) cli.classList.add("collapsed");
        var cn = treeNode(lb.icon, lb.text, columns.length === 0);
        cn.dataset.elid = el.id;
        if (el.id === treeSelectedId) cn.classList.add("selected");
        cn.addEventListener("click", function (ev) {
          ev.stopPropagation();
          selectElementById(el.id);
        });
        if (columns.length) {
          cn.querySelector(".caret").addEventListener("click", function (ev) {
            ev.stopPropagation();
            cli.classList.toggle("collapsed");
          });
        }
        cli.appendChild(cn);
        if (visibleColumns.length) {
          var columnUl = document.createElement("ul");
          visibleColumns.forEach(function (item) {
            var columnLi = document.createElement("li");
            var columnNode = treeNode("▥", item.label, true);
            columnNode.dataset.columnKey = item.key;
            if (item.key === treeSelectedColumnKey) columnNode.classList.add("selected");
            columnNode.addEventListener("click", function (ev) {
              ev.stopPropagation();
              selectTableColumn(el, item.key);
            });
            columnLi.appendChild(columnNode);
            columnUl.appendChild(columnLi);
          });
          cli.appendChild(columnUl);
        }
        ul.appendChild(cli);
      });
      if (q && !ul.children.length) return;
      li.appendChild(ul);
      root.appendChild(li);
    });
    if (!root.children.length) root.innerHTML = '<li class="empty">无匹配元素</li>';
    box.appendChild(root);
  }

  function highlightTree() {
    $$("#reportTree .node").forEach(function (n) {
      var selected = n.dataset.elid ? n.dataset.elid === treeSelectedId : !!n.dataset.columnKey && n.dataset.columnKey === treeSelectedColumnKey;
      n.classList.toggle("selected", selected);
    });
  }

  function selectElementById(id) {
    if (!hiprintTemplate) return;
    var found = null;
    (hiprintTemplate.printPanels || []).some(function (panel, index) {
      var el = (panel.printElements || []).filter(function (item) { return item.id === id; })[0];
      if (!el) return false;
      found = { panel: panel, index: index, element: el };
      return true;
    });
    if (!found || !found.element.designTarget || !found.element.designTarget.length) { toast("未找到该元素的设计态节点", "err"); return; }
    if (hiprintTemplate.editingPanel !== found.panel) hiprintTemplate.selectPanel(found.index);
    var el = found.element;
    var target = el.designTarget[0];
    if (el.printElementType && el.printElementType.type === "table" && window.hinnn && window.hinnn.event) {
      window.hinnn.event.trigger(el.getPrintElementSelectEventKey(), { printElement: el });
    } else {
      ["mousedown", "mouseup", "click"].forEach(function (t) {
        target.dispatchEvent(new MouseEvent(t, { bubbles: true, cancelable: true, view: window }));
      });
    }
    treeSelectedId = id;
    treeSelectedColumnKey = null;
    highlightTree();
    try { target.scrollIntoView({ block: "nearest", inline: "nearest" }); } catch (e) {}
  }

  function selectTableColumn(el, key) {
    selectElementById(el.id);
    var item = getTableColumns(el).filter(function (column) { return column.key === key; })[0];
    if (!item) { toast("未找到该表格列", "err"); return; }
    treeSelectedColumnKey = item.key;
    highlightTree();
    var rect = item.cell.getBoundingClientRect();
    var clientX = rect.left + rect.width / 2;
    var clientY = rect.top + rect.height / 2;
    ["mousedown", "mouseup", "click"].forEach(function (type) {
      item.cell.dispatchEvent(new MouseEvent(type, {
        bubbles: true,
        cancelable: true,
        view: window,
        button: 0,
        buttons: type === "mousedown" ? 1 : 0,
        clientX: clientX,
        clientY: clientY
      }));
    });
    var tabs = $$("#PrintElementOptionSetting .prop-tab-item");
    for (var i = 0; i < tabs.length; i++) {
      if (tabs[i].textContent.trim() === "列") {
        tabs[i].click();
        break;
      }
    }
  }

  function syncTreeSelection() {
    try {
      var panel = hiprintTemplate && hiprintTemplate.editingPanel;
      var sel = ((panel && panel.printElements) || []).filter(function (e) {
        var dt = e.designTarget;
        return dt && dt.length && (dt.hasClass("selected") || dt.find(".selected").length);
      });
      var id = sel.length ? sel[0].id : null;
      if (!id && propertyColumnMode && $("#PrintElementOptionSetting").children.length) return;
      if (id !== treeSelectedId) {
        treeSelectedId = id;
        treeSelectedColumnKey = null;
        highlightTree();
      }
    } catch (e) {}
  }

  function treeMove(dir) {
    if (!treeSelectedId) { toast("请先在结构树中选中元素", "err"); return; }
    var json = getTemplateJson();
    var modelPanels = (hiprintTemplate && hiprintTemplate.printPanels) || [];
    var state = "missing", targetPi = -1, targetJ = -1;
    (json.panels || []).forEach(function (p, pi) {
      var mels = (modelPanels[pi] && modelPanels[pi].printElements) || [];
      var i = -1;
      mels.forEach(function (e, k) { if (e.id === treeSelectedId) i = k; });
      if (i < 0) return;
      var arr = p.printElements || [];
      var j = i + dir;
      if (j < 0 || j >= arr.length || j >= mels.length) { state = "edge"; return; }
      var t = arr[i]; arr[i] = arr[j]; arr[j] = t;
      state = "ok"; targetPi = pi; targetJ = j;
    });
    if (state === "ok") {
      mountDesigner(json);
      var mp = (hiprintTemplate.printPanels || [])[targetPi];
      treeSelectedId = mp && mp.printElements[targetJ] && mp.printElements[targetJ].id;
      if (treeSelectedId) selectElementById(treeSelectedId);
      toast(dir < 0 ? "已上移" : "已下移");
    }
    else if (state === "edge") toast("已在最前/最后", "err");
    else toast("未找到选中元素", "err");
  }

  function treeDelete() {
    if (!treeSelectedId) { toast("请先在结构树中选中元素", "err"); return; }
    var panel = hiprintTemplate && (hiprintTemplate.editingPanel || (hiprintTemplate.printPanels || [])[0]);
    var el = ((panel && panel.printElements) || []).filter(function (e) { return e.id === treeSelectedId; })[0];
    if (!el) { toast("未找到选中元素", "err"); return; }
    try { panel.deletePrintElement(el); } catch (e) {}
    treeSelectedId = null;
    refreshStatus();
    toast("已删除元素");
  }

  // ---------- 数据树（迁移 FastReport Data 面板） ----------
  var dataSelectedPath = null;
  var dataDTO = {};
  var DTO_TYPES = ["string", "integer", "number", "boolean", "date", "datetime", "object", "array"];
  var SAMPLE_DATA = {
    title: "HiPrint 出货单",
    orderNo: "SO-20261124-001",
    date: "2026-11-24",
    customer: { name: "张三", phone: "13800000000", address: "广州市天河区示例路 100 号" },
    items: [
      { name: "A4 复印纸", spec: "70g 500张", qty: 10, price: 22.5, amount: 225 },
      { name: "中性笔", spec: "0.5mm 黑", qty: 50, price: 2, amount: 100 },
      { name: "订书机", spec: "标准型", qty: 5, price: 12, amount: 60 }
    ],
    total: 385,
    remark: "请验收后签收，七日内可退换。"
  };

  function parseDataDTO() {
    try {
      var dto = JSON.parse($("#dataDtoEditor").value || "{}");
      if (!dto || typeof dto !== "object" || Array.isArray(dto)) throw new Error("DTO 必须是 JSON 对象");
      return { data: dto, error: "" };
    } catch (e) {
      return { data: {}, error: e.message };
    }
  }

  function normalizeDTOType(type) {
    var value = String(type || "").trim().toLowerCase();
    return DTO_TYPES.indexOf(value) >= 0 ? value : "";
  }

  function countDTODefinitions(dto) {
    var count = 0;
    function walk(fields) {
      if (!fields || typeof fields !== "object" || Array.isArray(fields)) return;
      Object.keys(fields).forEach(function (key) {
        var item = fields[key];
        if (!item || typeof item !== "object" || Array.isArray(item)) return;
        count++;
        walk(item.fields);
      });
    }
    walk(dto);
    return count;
  }

  function updateDTOStatus(result) {
    var status = $("#dataDtoStatus");
    if (!status) return;
    if (result.error) {
      status.className = "dto-status err";
      status.textContent = "DTO 错误：" + result.error;
      return;
    }
    var count = countDTODefinitions(result.data);
    status.className = "dto-status" + (count ? " ok" : "");
    status.textContent = count ? "已配置 " + count + " 个字段定义" : "未配置，显示名将使用字段名";
  }

  function dtoChild(dtoEntry, key) {
    if (!dtoEntry || typeof dtoEntry !== "object") return null;
    if (dtoEntry.fields && typeof dtoEntry.fields === "object" && Object.prototype.hasOwnProperty.call(dtoEntry.fields, key)) {
      return dtoEntry.fields[key];
    }
    if (Object.prototype.hasOwnProperty.call(dtoEntry, key)) return dtoEntry[key];
    return null;
  }

  function dtoEntryAtPath(dto, path) {
    if (!path) return dto;
    var current = dto;
    var parts = path.split(".");
    for (var i = 0; i < parts.length; i++) {
      if (!current || typeof current !== "object") return null;
      if (current.fields && Object.prototype.hasOwnProperty.call(current.fields, parts[i])) current = current.fields[parts[i]];
      else if (Object.prototype.hasOwnProperty.call(current, parts[i])) current = current[parts[i]];
      else return null;
    }
    return current;
  }

  function appendDTOType(node, dtoEntry) {
    if (!dtoEntry || typeof dtoEntry !== "object") return;
    var type = normalizeDTOType(dtoEntry.type);
    if (!type) return;
    var badge = document.createElement("span");
    badge.className = "t-type";
    badge.textContent = type;
    node.appendChild(badge);
  }

  function buildDataTree() {
    var box = $("#dataTree");
    if (!box) return;
    var dtoResult = parseDataDTO();
    dataDTO = dtoResult.data;
    updateDTOStatus(dtoResult);
    var data;
    try { data = JSON.parse($("#dataEditor").value || "{}"); }
    catch (e) {
      dataFieldChoices = { text: [], arrays: [], arrayFields: Object.create(null), rows: [] };
      box.innerHTML = '<div class="empty">JSON 不合法，请在下方编辑器修正</div>';
      refreshFieldSuggestions();
      return;
    }
    dataFieldChoices = collectDataFieldChoices(data);
    refreshFieldSuggestions();
    var q = ($("#dataSearch").value || "").trim().toLowerCase();
    box.innerHTML = "";
    var ul = document.createElement("ul");
    var rootLi = dataNode(data, "", "根", q, dataDTO);
    if (rootLi) ul.appendChild(rootLi);
    else ul.innerHTML = '<li class="empty">无匹配字段</li>';
    box.appendChild(ul);
  }

  function dataNode(val, path, key, q, dtoEntry, suppressMeta) {
    var schema = dtoEntry && typeof dtoEntry === "object" && !Array.isArray(dtoEntry) ? dtoEntry : null;
    var meta = suppressMeta ? null : schema;
    var displayName = meta && typeof meta.displayName === "string" ? meta.displayName.trim() : "";
    var label = displayName || key;
    var searchText = (label + " " + key + " " + path).toLowerCase();
    var isBranch = val !== null && typeof val === "object";
    var li = document.createElement("li");
    var node;
    if (isBranch) {
      var entries = Array.isArray(val)
        ? val.map(function (v, i) { return [String(i), v]; })
        : Object.keys(val).map(function (k) { return [k, val[k]]; });
      var childUl = document.createElement("ul");
      var matched = 0;
      entries.forEach(function (en) {
        var childDTO = Array.isArray(val) ? schema : dtoChild(schema, en[0]);
        var cli = dataNode(en[1], path ? path + "." + en[0] : en[0], en[0], q, childDTO, Array.isArray(val));
        if (cli) { childUl.appendChild(cli); matched++; }
      });
      if (q && !matched && searchText.indexOf(q) < 0) return null;
      var countText = Array.isArray(val) ? " (" + val.length + ")" : " (" + entries.length + ")";
      node = treeNode(Array.isArray(val) ? "[]" : "{}", label + countText, false);
      if (displayName && displayName !== key && key) {
        var field = document.createElement("span");
        field.className = "t-field";
        field.textContent = "[" + key + "]";
        node.appendChild(field);
      }
      appendDTOType(node, meta);
      node.querySelector(".caret").addEventListener("click", function (ev) {
        ev.stopPropagation();
        li.classList.toggle("collapsed");
      });
      li.appendChild(node);
      li.appendChild(childUl);
    } else {
      var preview = JSON.stringify(val);
      if (q && searchText.indexOf(q) < 0 && String(preview).toLowerCase().indexOf(q) < 0) return null;
      node = treeNode(typeof val === "number" ? "#" : (typeof val === "boolean" ? "✓" : "abc"), label, true);
      if (displayName && displayName !== key && key) {
        var scalarField = document.createElement("span");
        scalarField.className = "t-field";
        scalarField.textContent = "[" + key + "]";
        node.appendChild(scalarField);
      }
      var v = document.createElement("span");
      v.className = "t-val";
      v.textContent = preview;
      node.appendChild(v);
      appendDTOType(node, meta);
      li.appendChild(node);
    }
    node.dataset.path = path;
    node.title = path || "根";
    if (path === dataSelectedPath) node.classList.add("selected");
    node.addEventListener("click", function (ev) {
      ev.stopPropagation();
      dataSelectedPath = path;
      $$("#dataTree .node").forEach(function (n) {
        n.classList.toggle("selected", n.dataset.path === dataSelectedPath);
      });
    });
    return li;
  }

  function getValueAtPath(obj, path) {
    if (!path) return obj;
    var current = obj;
    var parts = path.split(".");
    for (var i = 0; i < parts.length; i++) {
      if (current == null) return undefined;
      current = current[parts[i]];
    }
    return current;
  }

  function showSideTab(name) {
    var tab = $$(".side-tab").filter(function (item) { return item.dataset.tab === name; })[0];
    if (tab) tab.click();
  }

  function tableElementLabel(table) {
    var options = table.options || {};
    var label = String(options.title || options.field || "未命名表格");
    return options.field ? label + " [" + options.field + "]" : label;
  }

  function collectDTOImportFields(fields, prefix, items) {
    if (!fields || typeof fields !== "object" || Array.isArray(fields)) return;
    Object.keys(fields).forEach(function (key) {
      var meta = fields[key];
      if (!meta || typeof meta !== "object" || Array.isArray(meta)) return;
      var field = prefix ? prefix + "." + key : key;
      var item = {
        field: field,
        text: String(meta.displayName || "").trim() || field,
        type: normalizeDTOType(meta.type),
        actual: false,
        dto: true
      };
      items.push(item);
      collectDTOImportFields(meta.fields, field, items);
    });
  }

  function collectImportCandidates(value, dtoEntry) {
    var actualFields = [];
    value.forEach(function (row) { collectRowFields(row, "", actualFields); });
    var actualMap = Object.create(null);
    var candidates = actualFields.map(function (field) {
      var item = { field: field, text: "", type: "", actual: true, dto: false };
      actualMap[field] = item;
      return item;
    });
    var dtoItems = [];
    collectDTOImportFields(dtoEntry && dtoEntry.fields, "", dtoItems);
    dtoItems.forEach(function (item) {
      if (actualMap[item.field]) {
        actualMap[item.field].text = item.text;
        actualMap[item.field].type = item.type;
        actualMap[item.field].dto = true;
      } else {
        candidates.push(item);
      }
    });
    return candidates;
  }

  function importDictionaryFromData(table) {
    if (!hiprintTemplate || !table) { toast("请先选择目标表格", "err"); return; }
    if (dataSelectedPath === null) { toast("请先在数据树中选择数组字段", "err"); return; }
    var data;
    try { data = JSON.parse($("#dataEditor").value || "{}"); }
    catch (e) { toast("测试数据不是合法 JSON", "err"); return; }
    var value = getValueAtPath(data, dataSelectedPath);
    if (!Array.isArray(value)) { toast("请选择数组字段后再导入", "err"); return; }
    var dtoResult = parseDataDTO();
    dataDTO = dtoResult.data;
    var candidates = collectImportCandidates(value, dtoEntryAtPath(dataDTO, dataSelectedPath));
    if (!candidates.length) { toast("选中数组没有可导入的字段", "err"); return; }
    openDictionaryImportPreview(table, dataSelectedPath, candidates, false);
  }

  function openDictionaryImportPreview(table, path, candidates, setField) {
    var existingFields = getTableFields(table).map(function (item) {
      return Object.assign({}, item, { field: String(item.field || ""), text: String(item.text || item.field || "") });
    });
    var existingMap = Object.create(null);
    existingFields.forEach(function (item) { existingMap[item.field] = item; });
    var columnTitles = Object.create(null);
    try {
      getTableColumns(table).forEach(function (item) {
        var field = String(item.column.field || "");
        if (field && !columnTitles[field]) columnTitles[field] = String(item.column.title || field);
      });
    } catch (e) {}
    var rows = candidates.map(function (candidate) {
      var existing = existingMap[candidate.field];
      var dtoText = candidate.text || "";
      var text = existing ? existing.text : (dtoText || columnTitles[candidate.field] || candidate.field);
      var state = "已存在";
      var stateClass = "";
      if (!existing) {
        state = candidate.actual ? "新增" : "当前数据无值";
        stateClass = "new";
      } else if (dtoText && dtoText !== existing.text) {
        state = "显示名不同";
        stateClass = "changed";
      }
      return {
        field: candidate.field,
        text: text,
        dtoText: dtoText,
        type: candidate.type || String(existing && existing.type || ""),
        existing: !!existing,
        state: state,
        stateClass: stateClass
      };
    });
    var added = rows.filter(function (row) { return !row.existing; }).length;
    var existingCount = rows.length - added;
    var hasSync = rows.some(function (row) { return row.existing && row.dtoText && row.dtoText !== row.text; });
    openModal("导入字段字典",
      '<div class="di-summary" id="diSummary"></div>' +
      '<label class="di-sync" id="diSyncWrap" style="display:none"><input type="checkbox" id="diSyncNames">用 DTO 显示名覆盖已有字段</label>' +
      '<div class="di-table-wrap"><table class="di-table"><thead><tr><th>字段名</th><th>显示名</th><th>数据类型</th><th>状态</th></tr></thead><tbody id="diRows"></tbody></table></div>' +
      '<div class="fd-error" id="diError"></div>',
      [{ text: "取消" }, {
        text: "确认导入", primary: true, onClick: function () {
          var cleaned = existingFields.slice();
          var updated = 0;
          var addedCount = 0;
          for (var i = 0; i < rows.length; i++) {
            var row = rows[i];
            var input = $('#diRows tr[data-row-index="' + i + '"] .di-name');
            var field = row.field;
            var text = String(input.value || "").trim() || field;
            if (!/^[A-Za-z0-9_$.\-\u4e00-\u9fa5]+$/.test(field)) {
              $("#diError").textContent = "字段名不合法：" + field;
              input.focus();
              return;
            }
            if (/[<>]/.test(text)) {
              $("#diError").textContent = "显示名不能包含尖括号：" + field;
              input.focus();
              return;
            }
            var index = -1;
            for (var j = 0; j < cleaned.length; j++) {
              if (cleaned[j].field === field) { index = j; break; }
            }
            if (index >= 0) {
              var before = cleaned[index];
              var next = Object.assign({}, before, { field: field, text: text });
              if (row.type) next.type = row.type;
              if (before.text !== next.text || String(before.type || "") !== String(next.type || "")) updated++;
              cleaned[index] = next;
            } else {
              var item = { field: field, text: text };
              if (row.type) item.type = row.type;
              cleaned.push(item);
              addedCount++;
            }
          }
          var fieldChanged = !!setField && String(table.options.field || "") !== path;
          if (fieldChanged) {
            table.options.field = path;
            if (propertyTableElement === table) {
              propertyTableField = path;
              var fieldInput = findOptionControl("字段名");
              if (fieldInput) fieldInput.value = path;
            }
          }
          table.options.fields = cleaned;
          table.updateDesignViewFromOptions();
          var templateId = table.templateId || (hiprintTemplate && hiprintTemplate.id);
          if (templateId && window.hinnn && window.hinnn.event) {
            window.hinnn.event.trigger("hiprintTemplateDataChanged_" + templateId, "从数据页签导入字段字典");
          }
          refreshTableFieldsControl();
          refreshStatus();
          closeModal();
          if (!addedCount && !updated && !fieldChanged) toast("字段字典无需更新");
          else toast("字段字典已更新：新增 " + addedCount + "，更新 " + updated + (fieldChanged ? "，已绑定数据字段" : ""), "ok");
        }
      }]);
    $("#modal").classList.add("di-modal");
    $("#diSummary").textContent = "来源：" + path + "　目标：" + tableElementLabel(table) + "　新增 " + added + "　已有 " + existingCount;
    var tbody = $("#diRows");
    rows.forEach(function (row, index) {
      var tr = document.createElement("tr");
      tr.dataset.rowIndex = String(index);
      var fieldTd = document.createElement("td");
      var code = document.createElement("code");
      code.textContent = row.field;
      fieldTd.appendChild(code);
      var nameTd = document.createElement("td");
      var input = document.createElement("input");
      input.className = "di-name";
      input.value = row.text;
      input.setAttribute("aria-label", row.field + " 的显示名");
      nameTd.appendChild(input);
      var typeTd = document.createElement("td");
      typeTd.className = "di-type";
      typeTd.textContent = row.type || "—";
      var stateTd = document.createElement("td");
      var state = document.createElement("span");
      state.className = "di-state" + (row.stateClass ? " " + row.stateClass : "");
      state.textContent = row.state;
      stateTd.appendChild(state);
      tr.appendChild(fieldTd);
      tr.appendChild(nameTd);
      tr.appendChild(typeTd);
      tr.appendChild(stateTd);
      tbody.appendChild(tr);
    });
    if (hasSync) {
      $("#diSyncWrap").style.display = "flex";
      $("#diSyncNames").addEventListener("change", function () {
        if (!this.checked) return;
        rows.forEach(function (row, index) {
          if (!row.existing || !row.dtoText) return;
          $('#diRows tr[data-row-index="' + index + '"] .di-name').value = row.dtoText;
        });
      });
    }
  }

  function setByPath(obj, path, value) {
    var parts = path.split(".");
    var cur = obj;
    for (var i = 0; i < parts.length - 1; i++) {
      var k = parts[i];
      if (cur[k] == null || typeof cur[k] !== "object") cur[k] = /^\d+$/.test(parts[i + 1]) ? [] : {};
      cur = cur[k];
    }
    cur[parts[parts.length - 1]] = value;
  }

  function delByPath(obj, path) {
    var parts = path.split(".");
    var cur = obj;
    for (var i = 0; i < parts.length - 1; i++) {
      cur = cur && cur[parts[i]];
      if (cur == null) return false;
    }
    if (cur == null) return false;
    var k = parts[parts.length - 1];
    if (Array.isArray(cur)) cur.splice(Number(k), 1);
    else delete cur[k];
    return true;
  }

  function writeData(obj) {
    $("#dataEditor").value = JSON.stringify(obj, null, 2);
    buildDataTree();
  }

  function dataAdd() {
    openModal("添加字段",
      '<div class="form-row"><label>字段路径（点分层级，如 customer.name）</label><input id="mdPath" placeholder="customer.name" /></div>' +
      '<div class="form-row"><label>值（JSON 字面量或纯文本）</label><input id="mdValue" placeholder=\'"文本" / 123 / true / {"a":1}\' /></div>',
      [{ text: "取消" }, {
        text: "添加", primary: true, onClick: function () {
          var path = ($("#mdPath").value || "").trim();
          if (!path || path.split(".").some(function (s) { return !s; })) { toast("字段路径不合法", "err"); return; }
          var raw = $("#mdValue").value;
          var value;
          try { value = JSON.parse(raw); } catch (e) { value = raw; }
          var data = getData();
          setByPath(data, path, value);
          writeData(data);
          closeModal();
          toast("已添加字段：" + path, "ok");
        }
      }]);
  }

  function dataDel() {
    if (dataSelectedPath === null) { toast("请先在数据树中选中字段", "err"); return; }
    if (dataSelectedPath === "") { toast("不能删除根节点", "err"); return; }
    var data = getData();
    if (!delByPath(data, dataSelectedPath)) { toast("字段不存在", "err"); return; }
    var old = dataSelectedPath;
    dataSelectedPath = null;
    writeData(data);
    toast("已删除字段：" + old, "ok");
  }

  function dataSample() {
    dataSelectedPath = null;
    writeData(SAMPLE_DATA);
    toast("示例数据已载入", "ok");
  }

  // ---------- 本地预览（未连接服务时代入测试数据） ----------
  function localPreview() {
    var html;
    try { html = hiprintTemplate.getHtml(getData()); }
    catch (e) { toast("本地预览失败：" + e.message, "err"); return; }
    openModal("本地预览（已代入测试数据）", '<div class="local-preview" id="localPreviewBox"></div>');
    $("#modal").classList.add("wide");
    var node = html && html[0] ? html[0] : html;
    if (node) $("#localPreviewBox").appendChild(node);
    toast("未连接服务：使用设计引擎本地渲染", "ok");
  }

  // ---------- 设计器挂载 ----------
  function mountDesigner(templateJson) {
    clearTimeout(statusTimer);
    $("#hiprint-printTemplate").innerHTML = "";
    $("#PrintElementOptionSetting").innerHTML = "";
    hiprintTemplate = new hiprint.PrintTemplate({
      template: templateJson || {},
      settingContainer: "#PrintElementOptionSetting",
      // 引擎钩子名为 onDataChanged；拖拽/缩放/删除时高频触发，防抖刷新侧栏
      onDataChanged: function () {
        clearTimeout(statusTimer);
        statusTimer = setTimeout(refreshStatus, 100);
      }
    });
    if (window.hinnn && window.hinnn.event) {
      if (propertySelectionKey && propertySelectionHandler) window.hinnn.event.off(propertySelectionKey, propertySelectionHandler);
      propertySelectionKey = hiprintTemplate.getPrintElementSelectEventKey();
      propertySelectionHandler = function (event) {
        var element = event && event.printElement;
        propertyFieldKind = element && element.printElementType && element.printElementType.type === "table" ? "table" : "text";
        propertyColumnMode = !!(event && event.customOptionsInput && event.customOptionsInput.length);
        propertyTableElement = propertyFieldKind === "table" ? element : null;
        propertyColumn = propertyColumnMode && event.customOptionsInput[0] ? event.customOptionsInput[0].options : null;
        if (propertyFieldKind === "table" && element.options) propertyTableField = String(element.options.field || "");
        if (element) treeSelectedId = element.id;
        treeSelectedColumnKey = null;
        if (propertyColumnMode && element) {
          var selectedColumn = event.customOptionsInput[0].options;
          var columns = getTableColumns(element);
          for (var i = 0; i < columns.length; i++) {
            if (columns[i].column === selectedColumn) {
              treeSelectedColumnKey = columns[i].key;
              break;
            }
          }
        }
        refreshFieldSuggestions();
        highlightTree();
      };
      window.hinnn.event.on(propertySelectionKey, propertySelectionHandler);
    }
    hiprintTemplate.design("#hiprint-printTemplate");
    bindTableSelection();
    // 暴露实例，便于二次集成与控制台调试（官方 demo 同样暴露 hiprintTemplate）
    window.hiprintTemplate = hiprintTemplate;
    currentScale = 1;
    $("#zoomSelect").value = "1";
    $("#stZoom").textContent = "100%";
    refreshStatus();
  }

  function bindTableSelection() {
    if (!window.hinnn || !window.hinnn.event) return;
    var container = $("#hiprint-printTemplate");
    if (tableSelectionHandler) container.removeEventListener("click", tableSelectionHandler, true);
    tableSelectionHandler = function (event) {
      var tableTarget = event.target.closest && event.target.closest(".hiprint-printElement-table.design");
      if (!tableTarget) return;
      if (window.$(event.target).closest("thead td, .resizebtn, .del-btn, .hiprint-printElement-table-handle, input, textarea, select").length) return;
      var element = null;
      (hiprintTemplate.printPanels || []).some(function (panel) {
        element = (panel.printElements || []).filter(function (item) {
          return item.designTarget && item.designTarget[0] === tableTarget;
        })[0];
        return !!element;
      });
      if (element) window.hinnn.event.trigger(element.getPrintElementSelectEventKey(), { printElement: element });
    };
    container.addEventListener("click", tableSelectionHandler, true);
  }

  // ---------- 连接本地打印服务 ----------
  function setConn(online, text) {
    var pill = $("#connPill");
    pill.className = "conn-pill " + (online ? "online" : "offline");
    $("#connText").textContent = text;
    $("#stConn").textContent = text;
    $("#stDot").className = "st-dot " + (online ? "online" : "offline");
  }

  function connect(host) {
    host = (host || $("#hostInput").value || DEFAULT_HOST).trim();
    $("#hostInput").value = host;
    setConn(false, "连接中…");
    // setHost 内部会先 stop() 再 start()，可安全重连
    hiprint.hiwebSocket.setHost(host);
    socket = hiprint.hiwebSocket.socket;
    if (!socket) { setConn(false, "连接失败"); return; }

    socket.off && socket.off("connect").off("disconnect");
    socket.on("connect", function () {
      setConn(true, "已连接 " + host.replace(/^https?:\/\//, ""));
      socket.emit("getClientInfo");
      socket.emit("refreshPrinterList");
    });
    socket.on("disconnect", function () { setConn(false, "连接已断开"); });
    socket.on("connect_error", function () { setConn(false, "无法连接服务"); });

    socket.on("clientInfo", function (info) {
      if (info && (info.version || info.pluginVersion)) {
        $("#stPlugin").textContent = "客户端 " + (info.version || "") + " / 插件 " + (info.pluginVersion || "");
      }
    });
    socket.on("printerList", function (list) { setPrinters(list); });

    // 打印回调
    socket.on("success", function (res) { toast("打印任务已发送：" + (res && res.templateId || ""), "ok"); });
    socket.on("error", function (res) { toast("打印失败：" + ((res && res.msg) || "未知错误"), "err"); });

    // 预览 / PDF / 打印 回调
    socket.on("render-jpeg-success", function (d) { onPreview(d); });
    socket.on("render-jpeg-error", function (d) { toast("预览失败：" + ((d && d.msg) || "未知错误"), "err"); });
    socket.on("render-pdf-success", function (d) { onPdf(d); });
    socket.on("render-pdf-error", function (d) { toast("导出 PDF 失败：" + ((d && d.msg) || "未知错误"), "err"); });
    socket.on("render-print-success", function () { toast("已发送到打印机", "ok"); });
    socket.on("render-print-error", function (d) { toast("打印失败：" + ((d && d.msg) || "未知错误"), "err"); });

    // 主动再拉一次（部分版本 connect 后服务端会推送，这里兜底）
    setTimeout(function () { if (socket && socket.connected) socket.emit("refreshPrinterList"); }, 400);
  }

  function setPrinters(list) {
    printerList = list || [];
    var sel = $("#printerSelect");
    sel.innerHTML = "";
    if (!printerList.length) {
      sel.innerHTML = '<option value="">（无打印机 / 未连接）</option>';
      $("#stPrinter").textContent = "—";
      return;
    }
    printerList.forEach(function (p) {
      var name = typeof p === "string" ? p : (p.name || p.deviceName || "");
      var opt = document.createElement("option");
      opt.value = name; opt.textContent = name + (p && p.isDefault ? " (默认)" : "");
      sel.appendChild(opt);
    });
    var def = printerList.find(function (p) { return p && p.isDefault; });
    if (def) sel.value = def.name || def.deviceName || "";
    $("#stPrinter").textContent = sel.value || "—";
  }

  function selectedPrinter() { return $("#printerSelect").value || ""; }

  function requireConn() {
    if (!socket || !socket.connected) {
      toast("未连接打印服务，请先点击右上「连接」", "err");
      return false;
    }
    return true;
  }

  // ---------- 预览 / PDF / 打印 ----------
  function onPreview(d) {
    var blob = bufferToBlob(d && d.buffer, "image/jpeg");
    if (!blob) { toast("预览数据为空", "err"); return; }
    if (lastPreviewUrl) URL.revokeObjectURL(lastPreviewUrl);
    lastPreviewUrl = URL.createObjectURL(blob);
    $("#previewImg").src = lastPreviewUrl;
    $("#previewMask").classList.add("show");
    // 图片加载会触发滚动锚定把内容区推到底部，这里强制回顶
    var pb = $("#previewMask .preview-body");
    pb.scrollTop = 0;
    $("#previewImg").onload = function () { pb.scrollTop = 0; };
  }

  function onPdf(d) {
    var blob = bufferToBlob(d && d.buffer, "application/pdf");
    if (!blob) { toast("PDF 数据为空", "err"); return; }
    download(blob, "hiprint-" + Date.now() + ".pdf");
    toast("PDF 已导出", "ok");
  }

  function doPreview() {
    if (!socket || !socket.connected) { localPreview(); return; }
    socket.emit("render-jpeg", {
      template: getTemplateJson(),
      data: getData(),
      templateId: "preview-" + Date.now()
    });
    toast("正在生成预览…");
  }

  function doPdf() {
    if (!requireConn()) return;
    socket.emit("render-pdf", {
      template: getTemplateJson(),
      data: getData(),
      templateId: "pdf-" + Date.now()
    });
    toast("正在导出 PDF…");
  }

  function doPrint() {
    if (!requireConn()) return;
    var printer = selectedPrinter();
    // 走服务端渲染打印通道，兼容性最好
    socket.emit("render-print", {
      template: getTemplateJson(),
      data: getData(),
      printer: printer,
      templateId: "print-" + Date.now()
    });
    toast(printer ? ("正在打印到：" + printer) : "正在打印（默认打印机）…");
  }

  // ---------- 缩放 / 对齐 ----------
  function setZoom(scale) {
    scale = Math.max(0.4, Math.min(2.5, Math.round(scale * 100) / 100));
    currentScale = scale;
    try { hiprintTemplate.zoom(scale); } catch (e) {}
    $("#stZoom").textContent = Math.round(scale * 100) + "%";
    var sel = $("#zoomSelect");
    var match = Array.prototype.find.call(sel.options, function (o) { return parseFloat(o.value) === scale; });
    sel.value = match ? String(scale) : sel.value;
  }

  function align(type) {
    alignSelected(type);
  }

  // 基于选区快照的对齐（复刻 hiprint setElsAlign 的取值逻辑），
  // 避免工具栏点击导致选区被清空后 hiprint 内部读不到选中项。
  function alignSelected(type) {
    var els = _lastSelection;
    if (els.length < 2) { toast("请选中至少两个元素再对齐", "err"); return; }
    var L = Math.min.apply(null, els.map(function (e) { return e.options.left; }));
    var R = Math.max.apply(null, els.map(function (e) { return e.options.left + e.options.width; }));
    var T = Math.min.apply(null, els.map(function (e) { return e.options.top; }));
    var B = Math.max.apply(null, els.map(function (e) { return e.options.top + e.options.height; }));
    els.forEach(function (e) {
      var l = e.options.left, t = e.options.top;
      switch (type) {
        case "left": l = L; break;
        case "vertical": l = L + (R - L) / 2 - e.options.width / 2; break;
        case "right": l = R - e.options.width; break;
        case "top": t = T; break;
        case "horizontal": t = T + (B - T) / 2 - e.options.height / 2; break;
        case "bottom": t = B - e.options.height; break;
      }
      try {
        e.updateSizeAndPositionOptions(l, t);
        if (e.designTarget) {
          e.designTarget.css("left", e.options.displayLeft());
          e.designTarget.css("top", e.options.displayTop());
        }
      } catch (err) {}
    });
    refreshStatus();
  }

  // ---------- 插入元素 ----------
  // 说明：hiprint 的 addPrintXxx 只改数据模型、不渲染设计态目标，
  // 因此插入后统一用最新 JSON 重新挂载设计器来完成渲染。
  // tid 对应插件内置 defaultModule 的元素类型，默认选项与左侧面板一致。
  var INSERT_MAP = {
    "ins-text": ["defaultModule.text", { width: 80, height: 15, testData: "文本内容", fontSize: 14 }],
    "ins-image": ["defaultModule.image", { width: 120, height: 120 }],
    "ins-barcode": ["defaultModule.barcode", { width: 160, height: 60, testData: "123456789" }],
    "ins-qrcode": ["defaultModule.qrcode", { width: 80, height: 80, testData: "https://hi.print" }],
    "ins-hline": ["defaultModule.hline", { width: 300, height: 9 }],
    "ins-rect": ["defaultModule.rect", { width: 160, height: 100 }]
    // 表格结构较复杂，程序化插入易触发渲染异常，改由左侧面板拖拽（hiprint 原生方式）
  };

  function insertElement(act) {
    if (act === "ins-table") {
      var tab = document.querySelector('.side-tab[data-tab="elements"]');
      tab && tab.click();
      toast('请从左侧「元素」面板拖拽「表格 / 空白表格」到画布');
      return;
    }
    var preset = INSERT_MAP[act];
    if (!preset) return;
    var tid = preset[0], extra = preset[1];
    var et = hiprint.PrintElementTypeManager.getElementType(tid);
    if (!et) { toast("未找到元素类型：" + tid, "err"); return; }
    try {
      var panel = hiprintTemplate.editingPanel || (hiprintTemplate.printPanels && hiprintTemplate.printPanels[0]);
      panel.insertPrintElementToPanel({
        printElementType: et,
        options: Object.assign({ left: 60, top: 60, width: 160, height: 60 }, extra)
      });
      mountDesigner(getTemplateJson());
      toast("已插入元素");
    } catch (e) {
      toast("插入失败：" + e.message, "err");
    }
  }

  // ---------- 文件：新建 / 打开 / 保存 / 导出 ----------
  function newTemplate() {
    openModal("新建模板", '<div class="form-row"><label>纸张类型</label><select id="npPaper">' +
      '<option value="A4">A4 (210×297)</option><option value="A5">A5 (148×210)</option>' +
      '<option value="A6">A6 (105×148)</option><option value="label">标签 (60×40)</option>' +
      '<option value="receipt">小票 (58×80)</option></select></div>' +
      '<div class="form-row"><label>方向</label><select id="npOrient"><option value="portrait">纵向</option><option value="landscape">横向</option></select></div>' +
      '<p style="color:var(--muted);font-size:12px">新建将清空当前画布，未保存的内容会丢失。</p>',
      [{ text: "取消" }, {
        text: "新建", primary: true, onClick: function () {
          var sizes = { A4: [210, 297], A5: [148, 210], A6: [105, 148], label: [60, 40], receipt: [58, 80] };
          var s = sizes[$("#npPaper").value] || sizes.A4;
          var w = s[0], h = s[1];
          if ($("#npOrient").value === "landscape") { var t = w; w = h; h = t; }
          mountDesigner({ panels: [{ index: 0, width: w, height: h, paperHeader: 0, paperFooter: h, printElements: [] }] });
          closeModal();
          toast("已新建 " + w + "×" + h + "mm 模板", "ok");
        }
      }]);
  }

  function openFile() { $("#fileInput").click(); }

  // ---------- 页面设置 ----------
  var PAPER_TYPES = { A3: [420, 297], A4: [210, 297], A5: [210, 148], A6: [105, 148], B4: [250, 353] };
  function mm2pt(mm) { return Math.round(mm * 72 / 25.4 * 100) / 100; }
  function pt2mm(pt) { return Math.round(pt * 25.4 / 72 * 100) / 100; }

  function pageSettings() {
    var json = getTemplateJson();
    var panels = json.panels || [];
    if (!panels.length) { toast("请先打开或新建模板", "err"); return; }
    var typeOpts = '<option value="">自定义</option>' + Object.keys(PAPER_TYPES).map(function (k) {
      return '<option value="' + k + '">' + k + ' (' + PAPER_TYPES[k][0] + '×' + PAPER_TYPES[k][1] + ')</option>';
    }).join("");
    openModal("页面设置",
      '<div class="form-row"><label>目标页</label><select id="psPanel">' +
      panels.map(function (p, i) { return '<option value="' + i + '">页 ' + (i + 1) + '</option>'; }).join("") +
      '</select></div>' +
      '<div class="form-row"><label>纸张类型</label><select id="psType">' + typeOpts + '</select></div>' +
      '<div class="form-row"><label>宽 (mm)</label><input id="psWidth" type="number" step="0.1" min="1"></div>' +
      '<div class="form-row"><label>高 (mm)</label><input id="psHeight" type="number" step="0.1" min="1"></div>' +
      '<div class="form-row"><label>打印方向</label><select id="psOrient">' +
      '<option value="">跟随宽高</option><option value="1">纵向</option><option value="2">横向</option></select></div>' +
      '<div class="form-row"><label>页眉线 (mm)</label><input id="psHeader" type="number" step="0.1" min="0"></div>' +
      '<div class="form-row"><label>页脚线 (mm)</label><input id="psFooter" type="number" step="0.1" min="0"></div>' +
      '<div class="form-row"><label>页码</label><span style="display:flex;gap:14px;align-items:center">' +
      '<label style="display:flex;gap:4px;align-items:center"><input id="psNumShow" type="checkbox">显示</label>' +
      '<label style="display:flex;gap:4px;align-items:center"><input id="psNumCont" type="checkbox">跨页连续</label></span></div>' +
      '<p style="color:var(--muted);font-size:12px">页眉/页脚线为 0 或等于页高时隐藏；其余页级属性（水印、偏移、面板排列等）点击画布空白处在右侧属性面板调整。</p>',
      [{ text: "取消" }, {
        text: "应用", primary: true, onClick: function () {
          var p = panels[+$("#psPanel").value];
          var w = parseFloat($("#psWidth").value), h = parseFloat($("#psHeight").value);
          if (!(w > 0 && h > 0)) { toast("宽高需为大于 0 的数字", "err"); return; }
          p.width = w; p.height = h;
          var ty = $("#psType").value;
          if (ty) p.paperType = ty; else delete p.paperType;
          var or = $("#psOrient").value;
          if (or) p.orient = +or; else delete p.orient;
          p.paperHeader = mm2pt(parseFloat($("#psHeader").value) || 0);
          p.paperFooter = mm2pt(parseFloat($("#psFooter").value) || h);
          if ($("#psNumShow").checked) delete p.paperNumberDisabled; else p.paperNumberDisabled = true;
          p.paperNumberContinue = $("#psNumCont").checked;
          mountDesigner(json);
          refreshStatus();
          closeModal();
          toast("页面设置已应用", "ok");
        }
      }]);
    $("#psPanel").value = (hiprintTemplate.editingPanel && hiprintTemplate.editingPanel.index) || 0;
    function fill() {
      var p = panels[+$("#psPanel").value] || {};
      $("#psType").value = p.paperType && PAPER_TYPES[p.paperType] ? p.paperType : "";
      $("#psWidth").value = p.width || "";
      $("#psHeight").value = p.height || "";
      $("#psOrient").value = p.orient == 1 ? "1" : p.orient == 2 ? "2" : "";
      $("#psHeader").value = pt2mm(p.paperHeader || 0);
      $("#psFooter").value = pt2mm(p.paperFooter || mm2pt(p.height || 0));
      $("#psNumShow").checked = !p.paperNumberDisabled;
      $("#psNumCont").checked = p.paperNumberContinue !== false;
    }
    fill();
    $("#psPanel").onchange = fill;
    $("#psType").onchange = function () {
      var s = PAPER_TYPES[this.value];
      if (s) { $("#psWidth").value = s[0]; $("#psHeight").value = s[1]; }
    };
    ["psWidth", "psHeight"].forEach(function (id) {
      $("#" + id).oninput = function () {
        var s = PAPER_TYPES[$("#psType").value];
        if (s && (+$("#psWidth").value !== s[0] || +$("#psHeight").value !== s[1])) $("#psType").value = "";
      };
    });
  }

  function loadJsonText(text, name) {
    var json;
    try { json = JSON.parse(text); }
    catch (e) { toast("JSON 解析失败：" + e.message, "err"); return; }
    if (!json || typeof json !== "object" || !json.panels) {
      // 容错：直接是 panel 数组
      if (Array.isArray(json)) json = { panels: json };
      else { toast("不是有效的 hiprint 模板（缺少 panels）", "err"); return; }
    }
    mountDesigner(json);
    toast("已打开模板" + (name ? "：" + name : ""), "ok");
  }

  function saveJson() {
    var json = getTemplateJson();
    download(new Blob([JSON.stringify(json, null, 2)], { type: "application/json" }), "hiprint-template-" + Date.now() + ".json");
    toast("模板 JSON 已保存", "ok");
  }

  function exportHtml() {
    try {
      var html = hiprintTemplate.getHtml(getData());
      var doc = '<!DOCTYPE html><html lang="zh-CN"><head><meta charset="utf-8">' +
        '<link rel="stylesheet" media="print" href="' + PLUGIN_BASE + PLUGIN_VERSION + '_print-lock.css">' +
        '<title>HiPrint 导出</title></head><body>' +
        (html && html[0] ? html[0].outerHTML : (html instanceof HTMLElement ? html.outerHTML : "")) +
        '</body></html>';
      download(new Blob([doc], { type: "text/html" }), "hiprint-template-" + Date.now() + ".html");
      toast("HTML 已导出", "ok");
    } catch (e) {
      toast("导出 HTML 失败：" + e.message, "err");
    }
  }

  function clearCanvas() {
    openModal("清空画布", "<p>确定要清空当前模板的所有元素吗？此操作可用「撤销」恢复。</p>",
      [{ text: "取消" }, { text: "清空", primary: true, onClick: function () { try { hiprintTemplate.clear(); refreshStatus(); toast("画布已清空"); } catch (e) {} closeModal(); } }]);
  }

  // ---------- 数据面板 ----------
  function editData() {
    openModal("编辑测试数据 (JSON)",
      '<div class="form-row"><textarea id="mdData" spellcheck="false">' + ($("#dataEditor").value || "{}").replace(/</g, "&lt;") + "</textarea></div>",
      [{ text: "取消" }, {
        text: "应用", primary: true, onClick: function () {
          var v = $("#mdData").value;
          try { JSON.parse(v); } catch (e) { toast("JSON 不合法：" + e.message, "err"); return; }
          $("#dataEditor").value = v; closeModal(); toast("测试数据已更新", "ok");
        }
      }]);
  }

  // ---------- 帮助 ----------
  function about() {
    openModal("关于 HiPrint 在线模板设计器",
      '<div class="about-txt">' +
      '<p>本设计器基于 <code>vue-plugin-hiprint</code> 设计引擎，是 <b>electron-hiprint</b> 本地打印服务的配套 Web 端。</p>' +
      '<p>· 设计、排版、属性编辑均在浏览器本地完成，不依赖网络。</p>' +
      '<p>· 预览(JPEG)、导出 PDF、直接打印通过 socket.io 调用本地打印服务。</p>' +
      '<p>· 当前插件版本：<code>' + PLUGIN_VERSION + '</code>，服务地址：<code>' + $("#hostInput").value + '</code></p>' +
      '<p style="color:var(--muted)">可用 <code>?plugin=0.0.56&host=http://127.0.0.1:17521</code> 覆盖默认参数。</p>' +
      "</div>", [{ text: "知道了", primary: true, onClick: closeModal }]);
  }

  function docs() {
    openModal("快捷键说明",
      '<div class="kbd-list">' +
      "<kbd>Ctrl+Z</kbd><span>撤销</span>" +
      "<kbd>Ctrl+Y</kbd><span>重做</span>" +
      "<kbd>Ctrl+C</kbd><span>复制选中元素</span>" +
      "<kbd>Ctrl+V</kbd><span>粘贴</span>" +
      "<kbd>Delete</kbd><span>删除选中元素</span>" +
      "<kbd>Ctrl+S</kbd><span>保存模板 JSON</span>" +
      "<kbd>方向键</kbd><span>微调选中元素位置</span>" +
      "</div><p style='color:var(--muted);margin-top:12px'>多数快捷键由 hiprint 设计引擎内置处理，本页额外接管了 Ctrl+S。</p>",
      [{ text: "知道了", primary: true, onClick: closeModal }]);
  }

  // ---------- 选区快照 ----------
  // 点击工具栏/菜单时，hiprint 的全局事件会先清空画布选区，导致依赖选区的按钮读不到选中项。
  // 在 document 捕获阶段（早于 hiprint 的清空逻辑）对当前选区做快照，供工具栏按钮使用。
  var _lastSelection = [];
  function snapshotSelection() {
    // 从 DOM 的 .selected 标记反查模型元素：工具栏 mousedown 时 hiprint 尚未清空 DOM 选区标记，
    // 比直接读 getSelectEls() 更稳（后者可能已被全局事件清空）。
    try {
      var panel = hiprintTemplate && hiprintTemplate.editingPanel;
      _lastSelection = ((panel && panel.printElements) || []).filter(function (e) {
        var dt = e.designTarget;
        if (!dt || !dt.length) return false;
        return dt.hasClass("selected") || dt.find(".selected").length > 0;
      });
    } catch (e) { _lastSelection = []; }
  }

  function deleteSelected() {
    var els = _lastSelection;
    if (!els.length) { toast("请先选中要删除的元素", "err"); return; }
    var panel = hiprintTemplate.editingPanel || (hiprintTemplate.printPanels && hiprintTemplate.printPanels[0]);
    els.forEach(function (el) {
      try { panel.deletePrintElement(el); } catch (e) {}
    });
    _lastSelection = [];
    refreshStatus();
    toast("已删除 " + els.length + " 个元素");
  }

  // ---------- 复制 / 粘贴（自实现剪贴板）----------
  // hiprint 内置 copyJson/pasteJson 依赖 #copyArea 文本域，在部分环境下不可靠，
  // 这里改为缓存选中元素的实体，粘贴时走已验证的 insertPrintElementToPanel 路径。
  var _clipboard = null;

  function copySelected() {
    var els = _lastSelection;
    if (!els.length) { toast("请先选中要复制的元素", "err"); return; }
    var ids = els.map(function (e) { return e.id; });
    var json = getTemplateJson();
    var ents = ((json.panels && json.panels[0] && json.panels[0].printElements) || [])
      .filter(function (p) { return ids.indexOf(p.id) >= 0; });
    _clipboard = ents;
    toast("已复制 " + ents.length + " 个元素");
  }

  function pasteClipboard() {
    if (!_clipboard || !_clipboard.length) { toast("剪贴板为空，请先复制", "err"); return; }
    var panel = hiprintTemplate.editingPanel || (hiprintTemplate.printPanels && hiprintTemplate.printPanels[0]);
    var n = 0;
    _clipboard.forEach(function (ent) {
      var tid = ent.printElementType && ent.printElementType.tid;
      var et = hiprint.PrintElementTypeManager.getElementType(tid);
      if (!et) return;
      var opts = Object.assign({}, ent.options, {
        left: (ent.options.left || 0) + 12,
        top: (ent.options.top || 0) + 12
      });
      panel.insertPrintElementToPanel({ printElementType: et, options: opts });
      n++;
    });
    if (!n) { toast("粘贴失败：未识别的元素类型", "err"); return; }
    mountDesigner(getTemplateJson());
    toast("已粘贴 " + n + " 个元素");
  }

  // ---------- 动作分发 ----------
  var ACTIONS = {
    "new": newTemplate,
    "open": openFile,
    "save": saveJson,
    "export-html": exportHtml,
    "import-json": openFile,
    "clear": clearCanvas,
    "page-settings": pageSettings,
    "rotate-paper": function () {
      try { hiprintTemplate.rotatePaper(); refreshStatus(); toast("纸张已旋转"); }
      catch (e) { toast("旋转失败：" + e.message, "err"); }
    },
    "undo": function () { try { hiprintTemplate.undo(); } catch (e) {} },
    "redo": function () { try { hiprintTemplate.redo(); } catch (e) {} },
    "copy": copySelected,
    "paste": pasteClipboard,
    "delete": deleteSelected,
    "select-all": function () { try { hiprintTemplate.selectAllElements(); } catch (e) {} },
    "zoom-in": function () { setZoom(currentScale + 0.1); },
    "zoom-out": function () { setZoom(currentScale - 0.1); },
    "zoom-1": function () { setZoom(1); },
    "align-left": function () { align("left"); },
    "align-center": function () { align("vertical"); },
    "align-right": function () { align("right"); },
    "align-top": function () { align("top"); },
    "align-middle": function () { align("horizontal"); },
    "align-bottom": function () { align("bottom"); },
    "preview": doPreview,
    "pdf": doPdf,
    "print": doPrint,
    "refresh-printers": function () { if (requireConn()) { socket.emit("refreshPrinterList"); toast("已请求刷新打印机列表"); } },
    "edit-data": editData,
    "refresh-fields": refreshStatus,
    "apply-data": function () {
      try { JSON.parse($("#dataEditor").value || "{}"); }
      catch (e) { toast("测试数据不是合法 JSON", "err"); return; }
      buildDataTree();
      doPreview();
    },
    "tree-expand": function () { $$("#reportTree li").forEach(function (li) { li.classList.remove("collapsed"); }); },
    "tree-collapse": function () { $$("#reportTree li[data-tree-key]").forEach(function (li) { li.classList.add("collapsed"); }); },
    "tree-up": function () { treeMove(-1); },
    "tree-down": function () { treeMove(1); },
    "tree-del": treeDelete,
    "data-add": dataAdd,
    "data-del": dataDel,
    "data-sample": dataSample,
    "data-refresh": buildDataTree,
    "local-preview": localPreview,
    "about": about,
    "docs": docs,
    "toggle-grid": function (btn) {
      var on = $("#hiprint-printTemplate").classList.toggle("grid-on");
      $$("#hiprint-printTemplate .hiprint-printPaper").forEach(function (p) { p.classList.toggle("grid", on); });
      btn && btn.classList.toggle("checked", on);
    },
    "toggle-left": function (btn) {
      var hidden = $("#leftPanel").style.display === "none";
      $("#leftPanel").style.display = hidden ? "" : "none";
      $("#splitLeft").style.display = hidden ? "" : "none";
      btn && btn.classList.toggle("checked", hidden);
    },
    "toggle-right": function (btn) {
      var hidden = $("#rightPanel").style.display === "none";
      $("#rightPanel").style.display = hidden ? "" : "none";
      $("#splitRight").style.display = hidden ? "" : "none";
      btn && btn.classList.toggle("checked", hidden);
    }
  };

  function runAction(act, btnEl) {
    if (act && act.indexOf("ins-") === 0) return insertElement(act);
    var fn = ACTIONS[act];
    if (!fn) return;
    fn(btnEl);
  }

  // ---------- 菜单交互 ----------
  function initMenus() {
    var menus = $$(".menu");
    menus.forEach(function (m) {
      m.addEventListener("click", function (e) {
        var drop = m.querySelector(".menu-drop");
        if (drop && drop.contains(e.target)) return; // 点击菜单项不在此处理
        var wasOpen = m.classList.contains("open");
        menus.forEach(function (x) { x.classList.remove("open"); });
        if (!wasOpen) m.classList.add("open");
      });
      m.addEventListener("mouseenter", function () {
        if (menus.some(function (x) { return x.classList.contains("open"); })) {
          menus.forEach(function (x) { x.classList.remove("open"); });
          m.classList.add("open");
        }
      });
    });
    document.addEventListener("click", function (e) {
      if (!e.target.closest(".menu")) menus.forEach(function (x) { x.classList.remove("open"); });
    });
    // 菜单项点击
    $$(".menu-drop button").forEach(function (b) {
      b.addEventListener("click", function () {
        menus.forEach(function (x) { x.classList.remove("open"); });
        runAction(b.dataset.act, b);
      });
    });
    // 勾选态初始化
    $$('[data-check="1"]').forEach(function (b) { b.classList.add("checked"); });
  }

  // ---------- 侧栏 tab ----------
  function initTabs() {
    $$(".side-tab").forEach(function (t) {
      t.addEventListener("click", function () {
        var pane = t.dataset.tab;
        if (!pane) return;
        $$(".side-tab").forEach(function (x) { x.classList.remove("active"); });
        t.classList.add("active");
        $$(".tab-pane").forEach(function (p) { p.classList.toggle("active", p.dataset.pane === pane); });
      });
    });
  }

  // ---------- 分栏拖拽 ----------
  function initSplitters() {
    function drag(splitter, panel, dir) {
      splitter.addEventListener("mousedown", function (e) {
        e.preventDefault();
        var startX = e.clientX, startW = panel.getBoundingClientRect().width;
        function move(ev) {
          var w = dir === "left" ? startW + (ev.clientX - startX) : startW - (ev.clientX - startX);
          w = Math.max(160, Math.min(460, w));
          panel.style.flex = "0 0 " + w + "px";
          panel.style.width = w + "px";
        }
        function up() { document.removeEventListener("mousemove", move); document.removeEventListener("mouseup", up); }
        document.addEventListener("mousemove", move); document.addEventListener("mouseup", up);
      });
    }
    drag($("#splitLeft"), $("#leftPanel"), "left");
    drag($("#splitRight"), $("#rightPanel"), "right");
  }

  // ---------- 事件绑定 ----------
  function initEvents() {
    // 在捕获阶段对选区做快照（早于 hiprint 清空选区的全局逻辑），供工具栏按钮使用
    document.addEventListener("mousedown", function () { snapshotSelection(); }, true);
    // 点击工具栏/菜单栏时阻止 mousedown 冒泡到 document，减少 hiprint 误清空选区
    ["#toolbar", "#menubar"].forEach(function (sel) {
      var el = $(sel);
      el && el.addEventListener("mousedown", function (e) { e.stopPropagation(); });
    });
    // 工具栏
    $$(".tb").forEach(function (b) {
      b.addEventListener("click", function () { runAction(b.dataset.act, b); });
    });
    // 面板内整宽按钮（如数据页签的"应用到预览"）
    $$(".wide-btn").forEach(function (b) {
      b.addEventListener("click", function () { runAction(b.dataset.act, b); });
    });
    // 连接
    $("#btnConnect").addEventListener("click", function () { connect($("#hostInput").value); });
    $("#hostInput").addEventListener("keydown", function (e) { if (e.key === "Enter") connect($("#hostInput").value); });
    // 缩放
    $("#zoomSelect").addEventListener("change", function (e) { setZoom(parseFloat(e.target.value)); });
    // 打印机状态联动
    $("#printerSelect").addEventListener("change", function (e) { $("#stPrinter").textContent = e.target.value || "—"; });
    // 文件选择
    $("#fileInput").addEventListener("change", function (e) {
      var f = e.target.files && e.target.files[0];
      if (!f) return;
      var reader = new FileReader();
      reader.onload = function () { loadJsonText(String(reader.result), f.name); };
      reader.readAsText(f, "utf-8");
      e.target.value = "";
    });
    // 模态
    $("#modalClose").addEventListener("click", closeModal);
    $("#modalMask").addEventListener("click", function (e) { if (e.target === this) closeModal(); });
    $("#previewClose").addEventListener("click", function () { $("#previewMask").classList.remove("show"); });
    $("#previewMask").addEventListener("click", function (e) { if (e.target === this) this.classList.remove("show"); });
    $("#previewPrint").addEventListener("click", function () { $("#previewMask").classList.remove("show"); doPrint(); });
    // 键盘：Ctrl+S 保存（其余交给 hiprint 引擎）
    document.addEventListener("keydown", function (e) {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "s") { e.preventDefault(); saveJson(); }
    });
    // 属性面板提示：观察容器是否有内容
    var setting = $("#PrintElementOptionSetting");
    new MutationObserver(function () {
      $("#propHint").style.display = setting.children.length ? "none" : "";
      refreshFieldSuggestions();
    }).observe(setting, { childList: true, subtree: true });
    // 结构树 / 数据树
    $("#treeSearch").addEventListener("input", buildReportTree);
    $("#dataSearch").addEventListener("input", buildDataTree);
    var dataTimer = null;
    $("#dataEditor").addEventListener("input", function () {
      clearTimeout(dataTimer);
      dataTimer = setTimeout(buildDataTree, 300);
    });
    $("#dataDtoEditor").addEventListener("input", function () {
      clearTimeout(dataTimer);
      dataTimer = setTimeout(buildDataTree, 300);
    });
    // 画布选区变化后同步结构树高亮
    document.addEventListener("click", function () { setTimeout(syncTreeSelection, 0); });
    // 设计态控件的功能提示（插件生成的把手/删除按钮无 title）
    document.addEventListener("mouseover", function (e) {
      var t = e.target;
      if (!t.classList) return;
      if (t.classList.contains("hiprint-printElement-table-handle") && !t.title) t.title = "拖拽移动整个表格";
      if (t.classList.contains("del-btn") && !t.title) t.title = "删除该元素";
      if (t.classList.contains("resizebtn") && !t.title) t.title = t.classList.contains("r") ? "拖拽旋转元素" : "拖拽调整元素尺寸";
    });
  }

  // ---------- 动态加载插件并启动 ----------
  function loadPlugin(cb) {
    // print-lock.css（打印输出锁定样式，media=print 供 print2 使用）
    var link = document.createElement("link");
    link.rel = "stylesheet"; link.media = "print";
    link.href = PLUGIN_BASE + PLUGIN_VERSION + "_print-lock.css";
    document.head.appendChild(link);
    // 同时引入一份普通样式，保证画布内元素在屏幕上正常显示
    var link2 = document.createElement("link");
    link2.rel = "stylesheet"; link2.href = PLUGIN_BASE + PLUGIN_VERSION + "_print-lock.css";
    document.head.appendChild(link2);

    var script = document.createElement("script");
    script.src = PLUGIN_BASE + PLUGIN_VERSION + "_vue-plugin-hiprint.js";
    script.onload = function () { cb(null); };
    script.onerror = function () { cb(new Error("无法加载插件 " + PLUGIN_VERSION)); };
    document.head.appendChild(script);
  }

  function boot() {
    loadPlugin(function (err) {
      if (err) {
        setConn(false, "插件加载失败");
        toast("无法加载 vue-plugin-hiprint（版本 " + PLUGIN_VERSION + "）", "err");
        return;
      }
      var mod = window["vue-plugin-hiprint"];
      if (!mod || !mod.hiprint) { toast("插件初始化失败：未找到 hiprint", "err"); return; }
      hiprint = mod.hiprint;
      window.HIPRINT_CONFIG.text.default.width = 80;
      window.HIPRINT_CONFIG.text.default.height = 15;

      // 初始化设计引擎：必须显式注册插件导出的默认元素 provider，
      // 否则「常规/辅助」元素类型不会注册，左侧元素面板会为空。
      try {
        hiprint.init({ providers: [new mod.defaultElementTypeProvider()] });
      } catch (e) {
        hiprint.init();
      }

      // 左侧元素面板
      try {
        hiprint.PrintElementTypeManager.build(window.$(".hiprint-printElement-type"), "defaultModule");
      } catch (e) {
        toast("元素面板加载失败：" + e.message, "err");
      }

      // 默认 A4 模板
      mountDesigner({ panels: [{ index: 0, width: 210, height: 297, paperHeader: 0, paperFooter: 297, printElements: [] }] });

      // 绑定界面事件
      initMenus(); initTabs(); initSplitters(); initEvents();
      buildDataTree();

      $("#stPlugin").textContent = "插件 " + PLUGIN_VERSION;
      $("#hostInput").value = DEFAULT_HOST;

      // 连接本地打印服务
      connect(DEFAULT_HOST);
    });
  }

  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", boot);
  else boot();
})();
