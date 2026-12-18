import { methodNames, type Method } from "./types";
import { useApp } from "./context";
import { defaultBuyerGuide } from "../shared/buyer-guide";

export function StoreDocuments({ carrier, openReturns }: { carrier?: Method; openReturns?: boolean }) {
  const { settings } = useApp();
  if (!settings) return null;
  const guide = { ...defaultBuyerGuide, ...settings.buyerGuide };
  return (
    <footer className="store-footer">
      {carrier && carrier !== "PICKUP" && settings.carriers[carrier]?.enabled && <section className="detail-section">
        <h2>{methodNames[carrier]}</h2>
        <p className="pre-wrap">{settings.carriers[carrier].terms}</p>
        <p className="pre-wrap">{guide.shipping}</p>
        <p className="pre-wrap">{guide.dispatch}</p>
      </section>}
      <h2>Сведения и правила</h2>
      {settings.seller && <p className="pre-wrap">{settings.seller}</p>}
      <details className="document" open={openReturns}><summary>Возвраты и обращения</summary><p className="pre-wrap">{guide.returns}</p></details>
      <details className="document"><summary>Данные для получения</summary><p className="pre-wrap">{guide.privacy}</p></details>
      {settings.documentStatus === "APPROVED" ? Object.entries(settings.documents).map(([key,text])=><details className="document" key={key}><summary>{{privacy:"Обработка персональных данных",reservation:"Бронирование и получение",shipping:"Условия отправки",returns:"Правила возврата товаров"}[key] || key}</summary><p className="pre-wrap">{text}</p></details>) : <p className="small-text">Документы продавца готовятся к публикации. Приём реальных обращений откроется после проверки сведений и условий.</p>}
      <p className="small-text">Время Минска · цены в BYN</p>
    </footer>
  );
}
