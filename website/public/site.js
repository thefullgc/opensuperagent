const choices = document.querySelectorAll(".choices button");
for (const button of choices) {
  button.onclick = () => {
    for (const option of choices) {
      option.setAttribute("aria-pressed", String(option === button));
      document.getElementById(option.getAttribute("aria-controls")).hidden =
        option !== button;
    }
  };
}
for (const button of document.querySelectorAll(".terminal button")) {
  const label = button.textContent;
  const zh = document.documentElement.lang === "zh-CN";
  const code = button.parentElement.querySelector("code");
  let timer;
  button.onclick = async () => {
    try {
      await navigator.clipboard.writeText(code.textContent);
      button.textContent = zh ? "已复制" : "Copied!";
    } catch {
      const range = document.createRange();
      range.selectNodeContents(code);
      const selection = getSelection();
      selection.removeAllRanges();
      selection.addRange(range);
      button.textContent = zh ? "请手动复制" : "Copy manually";
    }
    clearTimeout(timer);
    timer = setTimeout(() => (button.textContent = label), 2000);
  };
}
